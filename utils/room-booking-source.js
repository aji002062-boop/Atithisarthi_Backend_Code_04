"use strict";

const ROOM_BOOKING_SOURCE_GROUPS = Object.freeze({
  website: Object.freeze(["online", "website", "web", "public_site"]),
  manual: Object.freeze(["staff", "admin", "walk-in", "phone", "whatsapp"])
});

const ROOM_BOOKING_SOURCE_LABELS = Object.freeze({
  online: "Website",
  website: "Website",
  web: "Website",
  public_site: "Website",
  staff: "Staff",
  admin: "Manager",
  "walk-in": "Walk-In",
  phone: "Phone",
  whatsapp: "WhatsApp"
});

function normalizeRoomBookingSourceValue(value = "") {
  return String(value || "").trim().toLowerCase().replace(/\s+/g, "-");
}

function getRoomBookingSourceGroup(value = "") {
  const source = normalizeRoomBookingSourceValue(value);
  if (ROOM_BOOKING_SOURCE_GROUPS.website.includes(source)) return "website";
  if (ROOM_BOOKING_SOURCE_GROUPS.manual.includes(source)) return "manual";
  return "legacy";
}

function getRoomBookingSourceLabel(value = "") {
  const source = normalizeRoomBookingSourceValue(value);
  return ROOM_BOOKING_SOURCE_LABELS[source] || (source ? "Legacy / Other" : "Legacy / Unknown");
}

function getRoomBookingSourceFilterValues(group = "") {
  const normalizedGroup = normalizeRoomBookingSourceValue(group);
  if (ROOM_BOOKING_SOURCE_GROUPS[normalizedGroup]) {
    return [...ROOM_BOOKING_SOURCE_GROUPS[normalizedGroup]];
  }

  const knownRawSources = Object.values(ROOM_BOOKING_SOURCE_GROUPS).flat();
  return knownRawSources.includes(normalizedGroup) ? [normalizedGroup] : [];
}

function buildRoomBookingSourceSummary(rows = []) {
  const empty = () => ({ total: 0, pending: 0, today: 0 });
  const summary = { website: empty(), manual: empty(), legacy: empty() };
  const today = new Date().toISOString().slice(0, 10);

  for (const row of Array.isArray(rows) ? rows : []) {
    const group = getRoomBookingSourceGroup(row.booking_source);
    const target = summary[group];
    target.total += 1;
    if (normalizeRoomBookingSourceValue(row.booking_status) === "pending") {
      target.pending += 1;
    }
    if (String(row.created_at || "").slice(0, 10) === today) {
      target.today += 1;
    }
  }

  return summary;
}

const SOURCE_COUNTS = `SELECT CASE WHEN booking_source = ANY($4::text[]) THEN 'website'
                   WHEN booking_source = ANY($5::text[]) THEN 'manual'
                   ELSE 'legacy' END AS source_group,
              count(*) AS total_count,
              count(*) FILTER (WHERE booking_status = 'pending') AS pending_count,
              count(*) FILTER (WHERE created_at >= date_trunc('day', CURRENT_TIMESTAMP AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS today_count
         FROM public.room_bookings
        WHERE tenant_id = $1::uuid AND property_id = $2::bigint AND hotel_slug = $3
        GROUP BY 1`;

// The dashboard's first page and all source badges share one snapshot.
// Keep search, historical filters and alternative sorts on the list adapter.
function bookingPageSql(source,limit,withReceipts,fromSession = false) {
  const sourceCode = source === "manual" ? "$5" : source === "website" ? "$4" : null;
  if (!sourceCode || !Number.isInteger(limit) || limit < 15 || limit > 50) {
    throw new Error("Unsupported booking page");
  }
  // Keep the scoped first page, counts and room join in one plan. Only
  // the validated owner branch reads and appends the financial fields.
  const amounts = `jsonb_build_object('payment_status',b.payment_status,
    'total_amount',b.total_amount,'advance_paid',b.advance_paid,'balance_amount',b.balance_amount,
    'checkout_amounts',
    ARRAY(SELECT jsonb_build_object('id', c.id, 'booking_id', c.booking_id, 'room_amount', c.room_amount)
      FROM public.room_checkout_receipts c
      WHERE c.tenant_id = $1::uuid AND c.property_id = $2::bigint AND c.hotel_slug = $3
        AND c.booking_id = b.id ORDER BY c.id))`;
  const receipts = fromSession
    ? ` || CASE WHEN auth.principal->>'role' = 'owner' THEN ${amounts} ELSE '{}'::jsonb END`
    : withReceipts ? ` || ${amounts}` : "";
  return `
    WITH visible AS MATERIALIZED (
      SELECT b.id,b.created_at FROM public.room_bookings b
       JOIN public.rooms r ON r.id = b.room_id
        AND r.tenant_id = $1::uuid AND r.property_id = $2::bigint AND r.hotel_slug = $3
      WHERE b.tenant_id = $1::uuid AND b.property_id = $2::bigint AND b.hotel_slug = $3
        AND b.booking_source = ANY(${sourceCode}::text[])
    ), first_page AS (
      SELECT id FROM visible ORDER BY created_at DESC LIMIT $6
    )
    SELECT (SELECT count(*) FROM visible) AS count,
      ARRAY(SELECT to_jsonb(groups) FROM (${SOURCE_COUNTS}) groups) AS counts,
      ARRAY(SELECT to_jsonb(page)${receipts}
        FROM first_page f JOIN public.room_bookings b ON b.id = f.id
          JOIN public.rooms r ON r.id = b.room_id
          AND r.tenant_id = $1::uuid AND r.property_id = $2::bigint AND r.hotel_slug = $3
        CROSS JOIN LATERAL (
          SELECT b.id,b.room_id,b.guest_name,b.check_in_date,b.check_out_date,b.total_nights,
            b.adults,b.children,b.booking_status,b.booking_source,b.created_at,b.updated_at,
            jsonb_build_object('room_number',r.room_number,'title',r.title,
              'room_type_id',r.room_type_id,'floor',r.floor) AS rooms
        ) page
        WHERE b.tenant_id = $1::uuid AND b.property_id = $2::bigint AND b.hotel_slug = $3
        ORDER BY b.created_at DESC
      ) AS data`;
}

async function readBookingFirstPage(scope, slug, source, limit, withReceipts) {
  const {readStaffSnapshot} = require("./tenant-database");
  const {rows:[result]} = await readStaffSnapshot(scope, slug, bookingPageSql(source,limit,withReceipts),
    [ROOM_BOOKING_SOURCE_GROUPS.website,ROOM_BOOKING_SOURCE_GROUPS.manual,limit]);
  return result;
}

// The hosted restricted role can read its own room bookings. Aggregate all
// three sources in one read-only transaction instead of probing an optional
// legacy RPC and falling back to nine HTTP counts.
async function readBookingSourceCounts(scope, slug, transaction) {
  if (!slug || scope?.propertySlug !== slug) throw new Error("Room summary scope mismatch");
  const sql = SOURCE_COUNTS;
  const groups = [ROOM_BOOKING_SOURCE_GROUPS.website, ROOM_BOOKING_SOURCE_GROUPS.manual];
  if (!transaction) {
    const {readStaffSnapshot} = require("./tenant-database");
    return (await readStaffSnapshot(scope, slug, sql, groups)).rows;
  }
  return transaction({tenantId:scope.tenantId, propertyId:scope.propertyId}, async client => {
    return (await client.query(sql, [scope.tenantId, scope.propertyId, slug, ...groups])).rows;
  }, {readOnly:true});
}

module.exports = {
  bookingPageSql,
  readBookingFirstPage,
  readBookingSourceCounts,
  ROOM_BOOKING_SOURCE_GROUPS,
  ROOM_BOOKING_SOURCE_LABELS,
  buildRoomBookingSourceSummary,
  getRoomBookingSourceFilterValues,
  getRoomBookingSourceGroup,
  getRoomBookingSourceLabel,
  normalizeRoomBookingSourceValue
};
