"use strict";

// Before capture, the gateway reserves an order ID for callback binding.
// It is not a kitchen ticket or a manually collectible sale.
function gatewayControlsOrder(order) {
  const status = String(order?.status || "").trim().toLowerCase();
  return status === "payment_pending" || status === "payment_failed";
}

function appliedOrderTotals(totals) {
  // Older Razorpay drafts included the alternative UPI quote even when the
  // full price was charged. Never mutate the stored row or a bill snapshot.
  const charge = Number(totals?.gatewayAmount);
  if (!(charge > 0) || charge !== Number(totals.total) ||
      charge !== Number(totals.normalTotal) || totals.gpayFinalTotal == null) return totals;
  const { gpayFinalTotal, gpayDiscount, upiDiscountPercent, ...applied } = totals;
  return applied;
}

function foodSalesRows(rows) {
  return rows.filter(order => {
    if (!gatewayControlsOrder(order)) return true;
    // Preserve verified legacy receipts even if an old operational flag
    // still says failed. They must not re-enter the kitchen.
    return order.payment_verified_at && ["paid", "refunded"].includes(order.payment_status);
  }).map(order => {
    const totals = appliedOrderTotals(order.totals);
    return totals === order.totals ? order : { ...order, totals };
  });
}

module.exports = { gatewayControlsOrder, appliedOrderTotals, foodSalesRows };
