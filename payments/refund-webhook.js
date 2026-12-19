"use strict";
const {withTenantTransaction}=require("../utils/tenant-database");
const {loadIntent,history,paid,matchRefund,record,reviewedBinding,verifyBalance}=require("./owner-review");
const {resolvePaymentGateway,PURPOSES}=require("./payment-gateway-resolver");

function requireMatch(ok) {
  if(!ok)throw Object.assign(new Error("Refund evidence requires review"),{code:"REFUND_REVIEW_REQUIRED"});
}

async function refundWebhook(event,intents,dependencies={}) {
  const payment=event.payload?.payload?.payment?.entity;
  const refund=event.payload?.payload?.refund?.entity;
  if(!event.gateway_account_id)return {paymentIntentId:null,skipped:true};
  requireMatch(event.provider==="razorpay" && event.webhook_secret_ref && event.merchant_ref &&
    event.payload.event===event.event_type && /^order_[A-Za-z0-9]+$/.test(payment?.order_id) &&
    payment.id===refund?.payment_id && /^pay_[A-Za-z0-9]+$/.test(payment.id) && /^rfnd_[A-Za-z0-9]+$/.test(refund?.id));
  const intent=await intents.findForVerification({providerOrderId:payment.order_id});
  // An inbox row has no tenant or property until complete_payment_webhook
  // links its intent. The authenticated gateway binding exists at enqueue.
  const unlinked=event.payment_intent_id===null && event.tenant_id===null && event.property_id===null;
  requireMatch(intent?.tenant_id && intent.property_id && intent.hotel_slug && intent.id &&
    (unlinked || (intent.tenant_id===event.tenant_id && String(intent.property_id)===String(event.property_id) &&
      (event.payment_intent_id==null || event.payment_intent_id===intent.id))) &&
    intent.provider===event.provider && intent.merchant_ref===event.merchant_ref &&
    intent.gateway_account_id===event.gateway_account_id && intent.provider_payment_id===payment.id &&
    intent.provider_order_id===payment.order_id && intent.operation==="FOOD_ORDER_PAYMENT" &&
    payment.captured===true && payment.currency==="INR" && payment.amount===Number(intent.expected_amount_minor));
  const scope={tenantId:intent.tenant_id,propertyId:String(intent.property_id),propertySlug:intent.hotel_slug};
  const {i,ledger}=await (dependencies.transaction||withTenantTransaction)(scope,async c=>({
    i:await loadIntent(c,scope,intent.id),ledger:await history(c,scope,[intent.id])
  }),{readOnly:true});
  requireMatch(paid(i) && i.gateway_account_id===event.gateway_account_id && i.merchant_ref===event.merchant_ref &&
    i.provider_order_id===payment.order_id && i.provider_payment_id===payment.id &&
    i.tenant_id===scope.tenantId && String(i.property_id)===scope.propertyId && i.hotel_slug===scope.propertySlug);
  // Never issue a refund in response to a notification. Resolve only a prior
  // owner reservation, including a provider response lost after submission.
  const row=ledger.find(r=>r.request_id===refund.receipt && r.payment_id===payment.id);
  requireMatch(row && (event.event_type==="refund.created" || event.event_type==="refund."+refund.status));
  matchRefund(row,refund);
  const terminal=["failed","processed"].includes(row.status);
  if(terminal){
    const lateCreation=event.event_type==="refund.created" && refund.status==="pending";
    requireMatch(row.status===refund.status || lateCreation);
    if(event.event_type==="refund.created")return {paymentIntentId:i.id,duplicate:true};
  }
  // The synchronous refund response can win the race. A separate final event
  // still needs a merchant read and a balance check before inbox completion.
  const binding=await (dependencies.resolve||resolvePaymentGateway)({...scope,provider:i.provider,
    purpose:PURPOSES.RECONCILE,paymentIntent:i});
  const adapter=reviewedBinding(i,binding,row.mode);
  const [evidence,refunds]=await Promise.all([adapter.getPaymentStatus(payment.id),adapter.listRefunds(payment.id)]);
  requireMatch(evidence.raw.id===payment.id && evidence.providerOrderId===payment.order_id &&
    evidence.amountMinor===payment.amount && evidence.currency===payment.currency &&
    ["captured","refunded"].includes(evidence.status));
  const remote=refunds.filter(r=>r.id===refund.id);
  requireMatch(remote.length===1);
  matchRefund(row,remote[0]);
  requireMatch(event.event_type==="refund.created" || event.event_type==="refund."+remote[0].status);
  if(remote[0].status==="processed") {
    const updated=ledger.map(r=>r===row?{...r,status:"processed",provider_refund_id:refund.id}:r);
    verifyBalance(i,evidence,updated,refunds);
  }
  if(!terminal)await (dependencies.record||record)(scope,row,remote[0]);
  return {paymentIntentId:i.id,duplicate:terminal,reconciled:remote[0].status==="processed"};
}
module.exports={refundWebhook};
