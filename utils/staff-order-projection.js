"use strict";

const STAFF_ORDER_LIST_FIELDS = [
  "id",
  "hotel_slug",
  "hotel_name",
  "order_type",
  "restaurant_table_id",
  "table_number",
  "order_source",
  "parent_order_id",
  "order_group_id",
  "order_entry_type",
  "order_sequence_label",
  "addon_sequence",
  "customer_name",
  "customer_phone",
  "customer_address",
  "payment_method",
  "payment_status",
  "billing_status",
  "bill_number",
  "billed_at",
  "paid_at",
  "payment_verified_at",
  "payment_gateway",
  "payment_amount",
  "gateway_order_id",
  "gateway_payment_id",
  "financial_snapshot_version",
  "room_id",
  "room_booking_id",
  "room_number",
  "room_service_guest_name",
  "room_service_charge_to_room",
  "status",
  "order_version",
  "kitchen_status",
  "note",
  "items",
  "totals",
  "payment_metadata",
  "gateway_transfer_id",
  "gateway_transfer_status",
  "gateway_settlement_status",
  "gateway_transfer_error",
  "created_at",
  "created_by_staff_id"
].join(",");
const STAFF_KDS_ORDER_FIELDS = [
  "id",
  "order_type",
  "restaurant_table_id",
  "table_number",
  "order_source",
  "order_entry_type",
  "order_sequence_label",
  "room_id",
  "room_booking_id",
  "room_number",
  "status",
  "order_version",
  "kitchen_status",
  "note",
  "items",
  "created_at",
  "created_by_staff_id"
].join(",");

// PostgreSQL sends each repeated column name once per row in a JSON
// object. Use the same fixed column list in both directions for the
// larger order history. Keep nullable fields, arrays and money intact.
const historyColumns = STAFF_ORDER_LIST_FIELDS.split(",");
const historyValues = historyColumns.map(column=>"o."+column).join(",");
function decodeOrderHistory(values) {
  if (!Array.isArray(values) || values.length !== historyColumns.length) {
    throw new Error("Invalid order history projection");
  }
  return Object.fromEntries(historyColumns.map((name,index)=>[name,values[index]]));
}

// Fixed projections shared between the normal scoped read and the live
// principal's active board. No user text is interpolated into these queries.
function scopedOrdersSql({kitchen, activeOnly, rangeStart}) {
  const fields = kitchen ? STAFF_KDS_ORDER_FIELDS + ",payment_status,billing_status" : STAFF_ORDER_LIST_FIELDS;
  const closed = kitchen ? `EXISTS (SELECT 1 FROM public.room_bookings b
      WHERE b.tenant_id = $1::uuid AND b.property_id = $2::bigint AND b.hotel_slug = $3
        AND b.id = o.room_booking_id AND b.booking_status = 'checked_out')` : "false";
  return `
    WITH recent AS MATERIALIZED (
      SELECT ${fields} FROM public.orders
      WHERE tenant_id = $1::uuid AND property_id = $2::bigint AND hotel_slug = $3
        ${kitchen ? "AND status NOT IN ('payment_pending', 'payment_failed')" : ""}
        ${rangeStart ? "AND created_at >= $5::timestamptz" : ""}
      ORDER BY created_at DESC LIMIT $4
    ), batches AS (
      SELECT r.order_id, jsonb_agg(to_jsonb(r) ORDER BY r.sequence_number) AS rounds,
             bool_or(coalesce(r.status::text, '') NOT IN ('served','cancelled')) AS open_round
        FROM public.order_rounds r JOIN recent o ON r.order_id = o.id::text
       WHERE r.tenant_id = $1::uuid AND r.property_id = $2::bigint AND r.hotel_slug = $3
       GROUP BY r.order_id
    )
    SELECT ${kitchen ? "to_jsonb(o)" : `jsonb_build_array(${historyValues})`} AS ticket, rounds, ${closed} AS closed,
      CASE WHEN s.id IS NOT NULL THEN jsonb_build_object('id',s.id,'hotel_slug',s.hotel_slug,
        'display_name',s.display_name,'role',s.role) END AS creator
    FROM recent o LEFT JOIN batches ON batches.order_id = o.id::text
    LEFT JOIN public.hotel_staff_access s ON s.id = o.created_by_staff_id
      AND s.tenant_id = $1::uuid AND s.property_id = $2::bigint AND s.hotel_slug = $3
    ${kitchen && activeOnly ? `WHERE coalesce(o.kitchen_status::text, '') NOT IN ('served','cancelled')
       OR batches.open_round IS TRUE` : ""}
    ORDER BY o.created_at DESC`;
}

function activeKitchenSql() {
  return scopedOrdersSql({kitchen:true, activeOnly:true})
    .replaceAll("$1::uuid", "auth.tid::uuid")
    .replaceAll("$2::bigint", "auth.pid::bigint")
    .replaceAll("$3", "(auth.principal->>'hotel_slug')")
    .replaceAll("$4", "120");
}

module.exports = {STAFF_ORDER_LIST_FIELDS,STAFF_KDS_ORDER_FIELDS,scopedOrdersSql,activeKitchenSql,decodeOrderHistory};
