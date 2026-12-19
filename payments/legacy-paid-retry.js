"use strict";
const { withTenantTransaction } = require("../utils/tenant-database");
const { getPaymentGatewayConfig, getPaymentGatewayAdapter, isPaymentGatewayConfigured } = require("../utils/payment-gateway");
const { resolvePaymentGateway, PURPOSES } = require("./payment-gateway-resolver");

// This path is only for verified website receipts predating PaymentIntents.
// A failure and a later payment are distinct attempts. Never send these
// historical orders through fulfillment, payment finalization or refunds.
const sql = `select o.id, o.payment_amount, o.payment_currency, o.payment_verified_at, o.paid_at,
    o.gateway_order_id, o.gateway_payment_id, o.gateway_status, o.created_at,
    o.payment_metadata->>'keyId' original_key, o.payment_metadata->>'amountMinor' quoted,
    o.payment_metadata#>>'{failure,recordedAt}' failed_at,
    o.payment_metadata#>>'{failure,gatewayPaymentId}' failed_payment,
    o.totals->>'total' total, o.gateway_signature, o.payment_gateway, o.order_source,
    o.gateway_transfer_id,
    exists(select from public.payment_intents i where i.tenant_id=o.tenant_id and i.property_id=o.property_id
      and (i.business_order_id=o.id::text or i.provider_order_id=o.gateway_order_id or i.provider_payment_id=o.gateway_payment_id)) linked
  from public.orders o
  where o.tenant_id=$1 and o.property_id=$2 and o.hotel_slug=$3 and o.payment_status='paid' and o.status='payment_failed'`;
const ids = s => [s.tenantId,s.propertyId,s.propertySlug];
const minor = row => Math.round(Number(row.payment_amount)*100);
function eligible(r) {
  const amount=minor(r);
  return r.linked === false && r.payment_gateway==="razorpay" && r.order_source==="website" &&
    r.gateway_status==="paid" && !r.gateway_transfer_id && r.payment_currency==="INR" &&
    /^rzp_test_[a-zA-Z0-9]+$/.test(r.original_key) && /^order_[a-zA-Z0-9]+$/.test(r.gateway_order_id) &&
    /^pay_[a-zA-Z0-9]+$/.test(r.gateway_payment_id) && /^pay_[a-zA-Z0-9]+$/.test(r.failed_payment) &&
    r.gateway_payment_id!==r.failed_payment && /^[0-9a-f]{64}$/.test(r.gateway_signature) &&
    Number.isSafeInteger(amount) && amount>0 && String(amount)===r.quoted && Math.round(Number(r.total)*100)===amount &&
    Date.parse(r.created_at)<=Date.parse(r.failed_at) && Date.parse(r.failed_at)<Date.parse(r.payment_verified_at) &&
    Date.parse(r.paid_at)===Date.parse(r.payment_verified_at);
}
function summarize(rows) {
  const conflicts=[], retries=[];
  for (const r of rows) {
    if (!eligible(r)) {
      conflicts.push(r.id);
      continue;
    }
    retries.push({order:r.id,amountMinor:minor(r),failedAt:r.failed_at,paidAt:r.payment_verified_at});
  }
  return {conflicts,legacyRetries:retries};
}
async function list(c,scope) {
  return summarize((await c.query(sql+" order by o.id desc limit 20",ids(scope))).rows);
}

async function lookupAdapter(scope,r) {
  const config=getPaymentGatewayConfig();
  if (config.isProduction || config.provider!=="razorpay" || !config.enabled) return null;
  if (r.original_key===config.razorpay.keyId && isPaymentGatewayConfigured()) return getPaymentGatewayAdapter();
  // Rotated keys can read old payments only within the same merchant account.
  // Never try another property's keys or fall back to an unrelated global key.
  const binding=await resolvePaymentGateway({...scope,provider:"razorpay",purpose:PURPOSES.NEW_PAYMENT});
  return binding.kind==="PER_PROPERTY" && binding.mode==="TEST" ? binding.adapter : null;
}
async function checkEvidence(r,adapter) {
  if (!eligible(r) || adapter?.provider!=="razorpay" || !adapter.publicKeyId?.startsWith("rzp_test_"))
    return "The original TEST receipt cannot be checked using this account.";
  if (adapter.publicKeyId===r.original_key && !adapter.verifyCheckoutEvidence({
    gatewayOrderId:r.gateway_order_id,gatewayPaymentId:r.gateway_payment_id,gatewaySignature:r.gateway_signature
  })) return "The original checkout signature did not match. Review the saved receipt.";
  const attempts=await adapter.getOrderPayments(r.gateway_order_id);
  if (!Array.isArray(attempts) || !attempts.length) return "The TEST account returned no payment attempts for the original order.";
  const matches=p=>p.order_id===r.gateway_order_id && p.amount===minor(r) && p.currency===r.payment_currency;
  if (!attempts.every(matches)) return "Order, amount or currency differs from the recorded receipt.";
  const first=attempts.find(p=>p.id===r.failed_payment);
  const last=attempts.find(p=>p.id===r.gateway_payment_id);
  if (!first || !last) return "The TEST merchant history does not include both recorded attempts.";
  if (attempts.length!==2) return "Razorpay lists additional attempts. Review the original order.";
  if (first.status!=="failed" || first.captured===true) return "The initial decline could not be confirmed.";
  if (last.status!=="captured" || last.captured!==true) return "Razorpay did not confirm capture on the recorded retry.";
  if (last.amount_refunded!==0 || last.refund_status) return "The refund balance needs separate verification.";
  const {raw}=await adapter.getPaymentStatus(r.gateway_payment_id);
  if (!raw || raw.id!==last.id || !matches(raw) || raw.status!=="captured" || raw.captured!==true ||
    raw.amount_refunded!==0 || raw.refund_status) return "The payment lookup differs from the order history.";
  return null;
}
async function verificationIssue(row,adapter) {
  try { return await checkEvidence(row,adapter); }
  catch(error) {
    if ([400,404].includes(error.providerStatus)) return "The current TEST account could not retrieve the historical Razorpay record. Review it in the original merchant dashboard.";
    if ([401,403].includes(error.providerStatus)) return "Razorpay denied this TEST account access. Verify the saved connection.";
    return "Razorpay lookup unavailable. Retry later.";
  }
}
async function reconcileLegacy(scope,id,check) {
  // The caller can only choose a local order. Never trust a user-supplied
  // payment ID, credential, amount, merchant, status or previous result.
  const row=await withTenantTransaction(scope,async c=>
    (await c.query(sql+" and o.id=$4",[...ids(scope),id])).rows[0],{readOnly:true});
  check(row && eligible(row),"No eligible historical retry for this property.",404);
  const adapter=await lookupAdapter(scope,row);
  const issue=await verificationIssue(row,adapter);
  check(!issue,issue+" No records changed.");
  return "Razorpay confirmed the failed attempt and later TEST capture for #" + row.id + ". The original order remains locked.";
}
module.exports={list,reconcileLegacy,eligible,verificationIssue,summarize};
