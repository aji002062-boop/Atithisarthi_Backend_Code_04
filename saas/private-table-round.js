"use strict";

const owner = require("./private-owner");
const { withTenantTransaction } = require("../utils/tenant-database");

// The shared create-round RPC only accepts an unfinished original ticket.
// In private testing the first ticket stays served while new rounds are cooked.
async function appendServedTableRound({ request: p }) {
  const scope = owner.scope;
  if (!owner.checkoutEnabled() || !owner.current(p.p_hotel_slug) || p.p_created_by_role !== "owner") {
    throw new Error("Private owner session required");
  }
  return withTenantTransaction(scope, async client => {
    const result = await appendLockedRound(client, scope, p);
    if (!owner.checkoutEnabled()) throw new Error("Private owner session expired");
    return result;
  });
}

async function appendLockedRound(client, scope, p) {
  const reject = (code, message) => ({ data: { ok: false, code, message }, intentPersisted: false });
  const keys = [scope.tenantId, scope.propertyId, scope.propertySlug, p.p_order_id];
  const { rows: [order] } = await client.query(
    `SELECT * FROM public.orders WHERE tenant_id=$1 AND property_id=$2 AND hotel_slug=$3
     AND id=$4 AND order_type='dine-in' AND parent_order_id IS NULL FOR UPDATE`, keys);
  if (!order) return reject("ORDER_NOT_FOUND", "Table order not found.");
  if (order.table_number !== p.p_table_number) return reject("TABLE_CHANGED", "The table changed.");
  const { rows: [prior] } = await client.query(
    `SELECT * FROM public.order_rounds WHERE tenant_id=$1 AND property_id=$2 AND hotel_slug=$3
     AND order_id=$4 AND idempotency_key=$5`, [...keys, p.p_idempotency_key]);
  if (prior) {
    if (prior.request_fingerprint !== p.p_request_fingerprint)
      return reject("IDEMPOTENCY_KEY_REUSED", "This request was already used for different items.");
    return { data: { ok: true, duplicate: true, order, round: prior }, intentPersisted: false };
  }
  if (order.status !== "completed" || order.kitchen_status !== "served")
    return reject("ORDER_CLOSED", "The order stage changed. Check the latest ticket.");
  if (order.payment_status !== "unpaid" || order.paid_at || order.gateway_payment_id || order.gateway_order_id)
    return reject("PAYMENT_LOCKED", "Payment has already started.");
  if (order.billing_status !== "not_billed" || order.bill_number || order.billed_at)
    return reject("BILLING_LOCKED", "A bill has already been issued.");
  if (String(order.order_version) !== String(p.p_expected_version))
    return reject("ORDER_VERSION_CONFLICT", "Order updated. Review the latest items before adding more.");
  const { rows: [next] } = await client.query(
    `SELECT coalesce(max(sequence_number),1)+1 AS seq FROM public.order_rounds
     WHERE tenant_id=$1 AND property_id=$2 AND hotel_slug=$3 AND order_id=$4`, keys);
  const sequence = Number(next.seq);
  const reference = "KOT-" + order.id + "-" + String(sequence).padStart(2,"0");
  const addedAt = new Date().toISOString();
  const items = JSON.stringify(p.p_items.map(item => ({
    ...item, orderRoundSequence: sequence, kotReference: reference, kitchenStatus: "new", addedAt
  })));
  const { rows: [round] } = await client.query(
    `INSERT INTO public.order_rounds (tenant_id,property_id,hotel_slug,order_id,sequence_number,
     kot_reference,source,status,items,totals_delta,note,idempotency_key,request_fingerprint,
     created_by_staff_id,created_by_role)
     VALUES ($1,$2,$3,$4,$5,$6,'staff','new',$7::jsonb,$8,$9,$10,$11,$12,'owner') RETURNING *`,
    [...keys, sequence, reference, items, p.p_totals_delta, p.p_note || null,
      p.p_idempotency_key, p.p_request_fingerprint, p.p_created_by_staff_id]);
  const { rows: [updated] } = await client.query(
    `UPDATE public.orders SET items=items || $5::jsonb, totals=$6, order_version=order_version+1,
     last_item_added_at=now() WHERE tenant_id=$1 AND property_id=$2 AND hotel_slug=$3
     AND id=$4 AND order_version=$7 RETURNING *`, [...keys, items, p.p_totals, p.p_expected_version]);
  if (!round || !updated) throw new Error("Round could not be confirmed");
  return { data: { ok: true, duplicate: false, order: updated, round }, intentPersisted: false };
}

module.exports = { appendServedTableRound };
