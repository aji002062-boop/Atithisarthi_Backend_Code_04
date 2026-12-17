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

// The hosted restricted role can read its own room bookings. Aggregate all
// three sources in one read-only transaction instead of probing an optional
// legacy RPC and falling back to nine HTTP counts.
async function readBookingSourceCounts(scope, slug, transaction) {
  if (!slug || scope?.propertySlug !== slug) throw new Error("Room summary scope mismatch");
  const sql = `SELECT CASE WHEN booking_source = ANY($4::text[]) THEN 'website'
                   WHEN booking_source = ANY($5::text[]) THEN 'manual'
                   ELSE 'legacy' END AS source_group,
              count(*) AS total_count,
              count(*) FILTER (WHERE booking_status = 'pending') AS pending_count,
              count(*) FILTER (WHERE created_at >= date_trunc('day', CURRENT_TIMESTAMP AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS today_count
         FROM public.room_bookings
        WHERE tenant_id = $1::uuid AND property_id = $2::bigint AND hotel_slug = $3
        GROUP BY 1`;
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
  readBookingSourceCounts,
  ROOM_BOOKING_SOURCE_GROUPS,
  ROOM_BOOKING_SOURCE_LABELS,
  buildRoomBookingSourceSummary,
  getRoomBookingSourceFilterValues,
  getRoomBookingSourceGroup,
  getRoomBookingSourceLabel,
  normalizeRoomBookingSourceValue
};
