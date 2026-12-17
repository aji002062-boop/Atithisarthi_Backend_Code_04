"use strict";

const STAFF_MENU_ITEM_JSON_SQL = `
  jsonb_build_object(
    'item_id', item.item_id,
    'item_type', item.item_type,
    'name', item.name,
    'description', item.description,
    'price', item.price,
    'image', item.image,
    'alt', item.alt,
    'badge', item.badge,
    'tag', item.tag,
    'category', item.category,
    'sort_order', item.sort_order
  )
`;

const menuSql = `SELECT ARRAY(SELECT ${STAFF_MENU_ITEM_JSON_SQL}
         FROM public.menu_items AS item
        WHERE item.tenant_id = $1::uuid
          AND item.property_id = $2::bigint
          AND item.hotel_slug = $3
          AND item.is_available = true
          AND item.is_archived = false
        ORDER BY item.category ASC,
                 item.sort_order ASC,
                 item.item_id ASC) AS items,
              ARRAY(SELECT to_jsonb(category)
         FROM public.menu_categories AS category
        WHERE category.tenant_id = $1::uuid
          AND category.property_id = $2::bigint
          AND category.hotel_slug = $3
        ORDER BY category.display_order ASC,
                 category.name ASC,
                 category.id ASC) AS categories`;
const roomsSql = `
          SELECT to_jsonb(r) AS room FROM public.rooms r
          WHERE tenant_id = $1::uuid AND property_id = $2::bigint AND hotel_slug = $3
          ORDER BY room_number ASC`;
const policySql = `SELECT to_jsonb(p) AS policy FROM public.hotel_room_advance_policies p
        WHERE tenant_id = $1::uuid AND property_id = $2::bigint AND hotel_slug = $3 LIMIT 2`;
const operationsSql = `
    SELECT ARRAY(
      SELECT to_jsonb(r) FROM public.rooms r
      WHERE tenant_id = $1::uuid AND property_id = $2::bigint AND hotel_slug = $3
      ORDER BY room_number ASC
    ) AS rooms, ARRAY(
      SELECT to_jsonb(b) FROM (
        SELECT id,room_id,guest_name,check_in_date,check_out_date,booking_status,
               payment_status,booking_source,created_at,updated_at
        FROM public.room_bookings
        WHERE tenant_id = $1::uuid AND property_id = $2::bigint AND hotel_slug = $3
          AND room_id IS NOT NULL AND booking_status::text = ANY($6::text[])
          AND check_in_date < $5::date AND check_out_date > $4::date
        ORDER BY check_in_date ASC
      ) b
    ) AS bookings, ARRAY(
      SELECT room_id::text FROM public.room_maintenance
      WHERE tenant_id = $1::uuid AND property_id = $2::bigint AND hotel_slug = $3
        AND status IN ('open','in_progress')
        AND start_at < ($5::date::timestamp AT TIME ZONE 'UTC')
        AND (end_at IS NULL OR end_at > ($4::date::timestamp AT TIME ZONE 'UTC'))
    ) AS blocked`;

// Select a fixed projection only for the canonical read routes. Other filters,
// legacy runtimes and writes continue through their original handlers.
function dashboardRead(req, capability, env) {
  if (req.method !== "GET" || !env.tenantRuntimeEnabled || !env.tenantRuntimeWritesEnabled) return;
  const path = String(req.originalUrl || req.url).split("?")[0];
  const query = req.query || {};
  if (capability === "pos") {
    if (path === "/api/staff/menu" && env.tenantRuntimeStaffMenuEnabled) return {kind:"menu"};
    if (path === "/api/staff/orders" && (query.range === undefined || query.range === "recent")) {
      const limit = query.limit === undefined ? 50 : Number(query.limit);
      if (Number.isInteger(limit) && limit > 0 && limit <= 50 &&
          (query.limit === undefined || query.limit === String(limit))) return {kind:"orders",limit};
    }
  }
  if (capability !== "pms") return;
  if (path === "/api/staff/room-booking/rooms") return {kind:"rooms"};
  if (path === "/api/staff/room-booking/advance-policy") return {kind:"policy"};
  if (path === "/api/staff/room-booking/operations") {
    const parsed = require("../validators/rooms").staffRoomAvailabilityQuerySchema.safeParse(query);
    if (parsed.success) return {kind:"operations",start:parsed.data.checkInDate,end:parsed.data.checkOutDate};
  }
}

// Scope comes solely from the freshly validated session. Dates and counts
// are tightly bounded again at the SQL boundary. No client-provided SQL.
function dashboardSql(spec, capability) {
  const args = ["auth.tid::uuid","auth.pid::bigint","(auth.principal->>'hotel_slug')"];
  let select;
  if (capability === "pos" && spec.kind === "menu") select = menuSql;
  if (capability === "pos" && spec.kind === "orders" &&
      Number.isInteger(spec.limit) && spec.limit >= 1 && spec.limit <= 50) {
    select = require("./staff-order-projection").scopedOrdersSql({});
    args.push(String(spec.limit));
  }
  if (capability === "pms") {
    if (spec.kind === "rooms") select = roomsSql;
    if (spec.kind === "policy") select = policySql;
    if (spec.kind === "operations" && [spec.start,spec.end].every(x =>
        typeof x === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x))) {
      select = operationsSql;
      const states = require("./room-availability").ACTIVE_BLOCKING_BOOKING_STATUSES;
      if (!states.every(x=>/^[a-z_]+$/.test(x))) throw new TypeError("Invalid booking state");
      args.push(`'${spec.start}'`,`'${spec.end}'`,`ARRAY['${states.join("','")}']`);
    }
  }
  if (!select) throw new TypeError("Invalid dashboard query");
  return select.replace(/\$(\d+)/g,(_,i)=>args[Number(i)-1]);
}

module.exports = {dashboardRead,dashboardSql,menuSql,roomsSql,policySql,operationsSql};
