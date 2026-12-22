"use strict";

// Before capture, the gateway reserves an order ID for callback binding.
// It is not a kitchen ticket or a manually collectible sale.
function gatewayControlsOrder(order) {
  const status = String(order?.status || "").trim().toLowerCase();
  return status === "payment_pending" || status === "payment_failed" || status === "paid_history";
}

// Early COD rows stored both prices without a selected total. Only project
// this exact, internally consistent whole-rupee format on unverified orders.
// Missing lifecycle columns must fail closed, as do actual payments and bills.
const legacyQuoteKeys = ["subtotal","gst","normalTotal","gpayDiscount","gpayFinalTotal"];
const protectedFields = [
  "payment_status","paid_at","payment_verified_at","payment_gateway","payment_amount",
  "gateway_order_id","gateway_payment_id","billing_status","billed_at","bill_number",
  "financial_snapshot_version"
];

function hasUnusedCodQuote(order, totals) {
  if (order?.payment_method !== "COD" || order.room_service_charge_to_room || order.status === "cancelled" ||
      gatewayControlsOrder(order) || protectedFields.some(key => order[key] !== null) ||
      !totals || Object.keys(totals).length !== legacyQuoteKeys.length ||
      !legacyQuoteKeys.every(k => Object.hasOwn(totals,k) && Number.isSafeInteger(totals[k]) && totals[k]>=0)) {
    return false;
  }
  const {subtotal,gst,normalTotal,gpayDiscount,gpayFinalTotal} = totals;
  if (!gpayDiscount || !gpayFinalTotal || subtotal+gst !== normalTotal ||
      gpayFinalTotal+gpayDiscount !== normalTotal || !Array.isArray(order.items) || !order.items.length) {
    return false;
  }
  let itemsTotal = 0;
  for (const item of order.items) {
    if (!Number.isSafeInteger(item?.qty) || item.qty <= 0 ||
        !Number.isSafeInteger(item.price) || item.price < 0) return false;
    itemsTotal += item.qty*item.price;
  }
  return itemsTotal === subtotal;
}

function appliedOrderTotals(totals, order) {
  if (hasUnusedCodQuote(order, totals)) {
    const {subtotal,gst,normalTotal} = totals;
    return {subtotal,gst,normalTotal,total:normalTotal};
  }
  // Older Razorpay drafts included the alternative UPI quote even when the
  // full price was charged. Never mutate the stored row or a bill snapshot.
  const charge = Number(totals?.gatewayAmount);
  if (!(charge > 0) || charge !== Number(totals.total) ||
      charge !== Number(totals.normalTotal) || totals.gpayFinalTotal == null) return totals;
  const { gpayFinalTotal, gpayDiscount, upiDiscountPercent, ...applied } = totals;
  return applied;
}

// Read models only. Keep the terminal kitchen flag and payment evidence intact.
function receiptStatus(order) {
  return order.status === "payment_failed" && order.payment_status === "paid" && order.payment_verified_at
    ? "paid_history" : order.status;
}

function foodSalesRows(rows) {
  return rows.filter(order => {
    if (!gatewayControlsOrder(order)) return true;
    // Preserve verified legacy receipts even if an old operational flag
    // still says failed. They must not re-enter the kitchen.
    return order.payment_verified_at && ["paid", "refunded"].includes(order.payment_status);
  }).map(order => {
    const totals = appliedOrderTotals(order.totals, order);
    return totals === order.totals ? order : { ...order, totals };
  });
}

module.exports = { gatewayControlsOrder, appliedOrderTotals, foodSalesRows, receiptStatus };
