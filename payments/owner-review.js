"use strict";
const { z } = require("zod");
const legacy = require("./legacy-paid-retry");
const {readGatewayEvidence,verifiedTestCycle,captureFees}=require("./gateway-evidence");
const settlement = require("./settlement-check");
const bcrypt = require("bcryptjs");
const { rateLimit } = require("express-rate-limit");
const { withTenantTransaction } = require("../utils/tenant-database");
const { getTenantRequestScope } = require("../utils/tenant-request-context");
const { supabase } = require("../utils/supabase");
const { PaymentIntentStore } = require("./payment-intent-store");
const { findFailedGatewayPayment, validateCapturedEvidence } = require("./payment-domain");
const { finalizeCapturedEvidence } = require("./payment-finalizer");
const { notifyPaidOrderAfterFinalization } = require("./paid-order-notification");
const { resolvePaymentGateway, PURPOSES } = require("./payment-gateway-resolver");
const commercial = require("./commercial-checkout");

class ReviewError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function check(ok, message, status = 409) {
  if (!ok) throw new ReviewError(status, message);
}

const reconcileSchema = z.object({ intentId: z.string().uuid() }).strict();
const refundDetails = {
  orderId:z.string().regex(/^[1-9][0-9]{0,17}$/),
  refundType:z.enum(["partial","full"])
};
const refundSchema = reconcileSchema.extend({
  fundsChecked:z.literal(true).optional(),
  orderId:refundDetails.orderId.optional(), refundType:refundDetails.refundType.optional(),
  requestId: z.string().uuid(), amountMinor: z.number().int().min(100).max(1000000000),
  refundedMinor: z.number().int().min(0), reason: z.enum(["customer_request","duplicate","service_issue"]),
  currentPin: z.string().regex(/^\d{4,12}$/), confirmTest: z.literal(true)
}).strict();
const liveRefundSchema=refundSchema.omit({confirmTest:true}).extend({...refundDetails,confirmLive:z.literal(true)}).strict();
const resumeTestSchema=refundSchema.extend({...refundDetails,resumeTest:z.literal(true)}).strict();

// Only this module can grant a single dispatch after a committed reservation.
// A JSON body or an adapter for another merchant cannot supply that grant.
const liveDispatches = new WeakMap();
function consumeLiveDispatch(grant,send,paymentId,amount,receipt) {
  const expected=liveDispatches.get(grant);
  liveDispatches.delete(grant);
  return !!expected && expected.send===send && expected.paymentId===paymentId &&
    expected.amount===amount && expected.receipt===receipt && commercial.productionMerchantRuntime();
}
function canRefund(i,gateway,ledger) {
  return paid(i) && !i.closed_at && !i.requires_reconciliation && gateway.perHotelFeatureEnabled &&
    gateway.resolutionMode==="PER_PROPERTY" && gateway.status==="ACTIVE" && gateway.webhookConfigured &&
    gateway.configured && gateway.secretConfigured && gateway.accountId===i.gateway_account_id &&
    gateway.merchantRef===i.merchant_ref && gateway.credentialRef===i.credential_ref &&
    (gateway.mode==="TEST" || (gateway.mode==="LIVE" && gateway.liveRefundAllowed===true)) &&
    ledger.every(r=>r.mode===gateway.mode && r.payment_id===i.provider_payment_id);
}

function owner(req) {
  const p = req.authPrincipal;
  check(req.staffRole === "owner" && p?.role === "owner" && p.principal_type === "hotel_staff" &&
    req.authSession?.session_id && req.staffPlan?.allowed === true, "Owner session required.", 403);
  const scope = getTenantRequestScope(req);
  check(p.tenant_id === scope.tenantId && String(p.property_id) === scope.propertyId &&
    p.hotel_slug === scope.propertySlug && p.hotel_slug === req.staffHotelSlug, "Property access denied.", 403);
  return { ...scope, actor: p.principal_id };
}

const ids = scope => [scope.tenantId, scope.propertyId, scope.propertySlug];
const selectIntent = `select i.id,i.tenant_id,i.property_id,i.hotel_slug,i.business_order_id,i.operation,
  i.provider,i.status,i.gateway_account_id,i.merchant_ref,i.credential_ref,i.provider_order_id,
  i.provider_payment_id,i.expected_amount_minor,i.currency,i.created_at,i.requires_reconciliation,
  i.version,i.provider_status,i.last_error_code,i.paid_at,closed.closed_at,o.gateway_status,o.billing_status,o.kitchen_status,
  o.id order_id, o.status order_status, o.payment_status, o.gateway_payment_id, o.payment_verified_at,
  o.gateway_order_id, o.payment_amount, o.payment_currency, o.gateway_transfer_id, o.gateway_settlement_status
  from public.payment_intents i left join public.food_test_checkout_closures closed
    on closed.intent_id=i.id and closed.tenant_id=i.tenant_id and closed.property_id=i.property_id
  left join public.orders o on o.tenant_id=i.tenant_id and o.property_id=i.property_id
    and o.hotel_slug=i.hotel_slug and o.id=case when i.business_order_id ~ '^[0-9]{1,18}$' then i.business_order_id::bigint end
  where i.tenant_id=$1 and i.property_id=$2 and i.hotel_slug=$3 and i.operation='FOOD_ORDER_PAYMENT' and i.provider='razorpay'`;

function bound(i) {
  return !!(i.gateway_account_id && i.provider_order_id && i.order_id && i.gateway_order_id === i.provider_order_id &&
    i.currency === "INR" && i.order_status !== "payment_failed" && !i.gateway_transfer_id);
}
function paid(i) {
  return bound(i) && i.status === "PAID" && i.payment_status === "paid" && i.payment_verified_at &&
    !!i.provider_payment_id && i.provider_payment_id === i.gateway_payment_id && i.payment_currency === i.currency &&
    Math.round(Number(i.payment_amount) * 100) === Number(i.expected_amount_minor);
}
function summary(history) {
  return {
    refundedMinor: history.reduce((sum, r) => sum + (r.status === "processed" ? Number(r.amount_minor) : 0), 0),
    open: history.find(r => ["unknown","pending"].includes(r.status))
  };
}
async function history(c, scope, list) {
  return (await c.query(`select intent_id, payment_id, request_id, provider_refund_id, status, mode, amount_minor, reason, created_at, actor_id, refusal_code
    from public.food_payment_refunds where tenant_id=$1 and property_id=$2 and intent_id=any($3::uuid[])
    order by created_at desc,request_id desc`, [scope.tenantId,scope.propertyId,list])).rows;
}
function needsFundsCheck(ledger){
  return ledger[0]?.status==="failed" && ["balance","test_restriction"].includes(ledger[0].refusal_code);
}
function checkFundsConfirmation(ledger,input){
  // The owner attests to a separate dashboard check. Razorpay remains
  // authoritative. Never accept a balance or authorize an amount from it.
  check(!needsFundsCheck(ledger) || input.fundsChecked===true,
    "Check the Online available balance in Razorpay and refresh before retrying.");
}
async function review(scope, offset, gateway) {
  return withTenantTransaction(scope, async c => {
    const {rows} = await c.query(selectIntent + " order by i.created_at desc,i.id desc limit 31 offset $4", [...ids(scope),offset]);
    const page = rows.slice(0,30);
    const refunds = await history(c,scope,page.map(i => i.id));
    const historical = await legacy.list(c,scope);
    const proof=await readGatewayEvidence(c,scope,gateway);
    const fees=await captureFees(c,scope,gateway,page.filter(paid).map(i=>i.id));
    return {
      mode: gateway.mode, liveAllowed: gateway.liveConfigurationAllowed, checkoutOff: gateway.checkoutOff === true,
      liveRefundAllowed: gateway.liveRefundAllowed===true,
      routed: gateway.perHotelFeatureEnabled && gateway.status === "ACTIVE" && gateway.resolutionMode === "PER_PROPERTY",
      saved: gateway.configured && gateway.secretConfigured, webhook: gateway.webhookConfigured,
      ...proof, testCycleVerified:verifiedTestCycle(gateway,proof), ...historical,
      more: rows.length > 30,
      payments: page.map(i => {
        const ledger = refunds.filter(r => r.intent_id === i.id);
        const {refundedMinor,open} = summary(ledger);
        const sameAccount=i.gateway_account_id===gateway.accountId && i.merchant_ref===gateway.merchantRef && i.credential_ref===gateway.credentialRef &&
          (gateway.mode==="TEST" || (gateway.mode==="LIVE" && require("../config/env").env.isProduction));
        const canCheck = !i.closed_at && sameAccount && bound(i) && (paid(i) || (["PENDING","CREATED","AUTHORIZED"].includes(i.status) &&
          i.order_status === "payment_pending" && i.payment_status === "unpaid"));
        return { intentId:i.id, order:i.order_id, createdAt:i.created_at, status:i.status,
          amountMinor:Number(i.expected_amount_minor), refundedMinor, canCheck:!!canCheck,
          feeMinor:fees.get(i.id)<=Number(i.expected_amount_minor)?fees.get(i.id):null,
          needsFundsCheck:needsFundsCheck(ledger),
          closedAt:i.closed_at || null, canCloseTest:!!(gateway.mode==="TEST" && sameAccount && closable(i) && !ledger.length),
          settlement:i.gateway_settlement_status || null, needsReview:i.requires_reconciliation ||
            !!open || (!i.closed_at && !canCheck && !["FAILED","CANCELLED"].includes(i.status)),
          refunds:ledger.map(r => ({status:r.status,amountMinor:Number(r.amount_minor),reason:r.reason,at:r.created_at,
            ...(r.refusal_code?{notice:refusalNotices[r.refusal_code]}:{})})),
          canCompare:!!(paid(i) && sameAccount && !open),
          canRefund:!!(canRefund(i,gateway,ledger) && !open && Number(i.expected_amount_minor)-refundedMinor >= 100)
        };
      })
    };
  }, {readOnly:true});
}
async function loadIntent(c, scope, id, lock = false) {
  const {rows:[intent]} = await c.query(selectIntent + " and i.id=$4" + (lock ? " for update of i" : ""), [...ids(scope),id]);
  check(intent,"Payment unavailable.",404);
  check(!intent.closed_at,"This TEST checkout is already closed.");
  check(bound(intent),"Manual review required. Order or merchant binding is unavailable.");
  return intent;
}
function testBinding(i, binding) {
  const a = binding.adapter;
  check(binding.kind === "PER_PROPERTY" && binding.mode === "TEST" && binding.gatewayAccountId === i.gateway_account_id &&
    a.merchantRef === i.merchant_ref && a.credentialRef === i.credential_ref && a.publicKeyId.startsWith("rzp_test_"),
  "Only the original property TEST account is supported.");
  return a;
}
function reviewedBinding(i,binding,mode) {
  if(mode==="TEST")return testBinding(i,binding);
  const a=binding.adapter;
  check(mode==="LIVE" && require("../config/env").env.isProduction && binding.kind==="PER_PROPERTY" &&
    binding.mode==="LIVE" && binding.gatewayAccountId===i.gateway_account_id &&
    a.merchantRef===i.merchant_ref && a.credentialRef===i.credential_ref &&
    a.publicKeyId.startsWith("rzp_live_"),"LIVE processing is locked or the account does not match.");
  return a;
}
function matchRefund(r, remote) {
  check(remote && /^rfnd_[a-zA-Z0-9]+$/.test(remote.id) && (!r.provider_refund_id || r.provider_refund_id === remote.id) &&
    remote.receipt === r.request_id && remote.payment_id === r.payment_id && remote.currency === "INR" &&
    remote.amount === Number(r.amount_minor) && ["pending","processed","failed"].includes(remote.status),
  "Unconfirmed refund. Check the original merchant account before retrying.");
}
async function record(scope, r, remote) {
  matchRefund(r,remote);
  await withTenantTransaction(scope,c => c.query(`update public.food_payment_refunds
    set provider_refund_id=$4,status=$5,reviewed_at=clock_timestamp()
    where tenant_id=$1 and property_id=$2 and request_id=$3 and status in ('unknown','pending')
      and (provider_refund_id is null or provider_refund_id=$4)`,[scope.tenantId,scope.propertyId,r.request_id,remote.id,remote.status]));
}
function verifyBalance(i, evidence, ledger, remote) {
  const {refundedMinor,open} = summary(ledger);
  check(!open,"Refund pending. Check status before another request.");
  check(ledger.every(r => r.status !== "processed" ||
    remote.filter(x => x.id === r.provider_refund_id && x.status === "processed").length === 1) &&
    remote.every(x => x.status === "failed" || ledger.some(r => r.provider_refund_id === x.id && r.status === "processed" &&
    x.status === "processed" && x.receipt === r.request_id && x.amount === Number(r.amount_minor) &&
    x.payment_id === i.provider_payment_id && x.currency === i.currency)) &&
    evidence.raw.amount_refunded === refundedMinor, "Provider and local refunds differ. Review the merchant dashboard.");
  return refundedMinor;
}
function authorizeAmount(i, input, refunded) {
  const left=Number(i.expected_amount_minor)-refunded-input.amountMinor;
  check((input.orderId===undefined || input.orderId===String(i.order_id)) &&
    refunded===input.refundedMinor && Number.isSafeInteger(input.amountMinor) && input.amountMinor>=100 && left>=0,
    "Balance changed or amount exceeds remaining payment. Refresh the review.");
  check((left===0 || left>=100) && (!input.refundType || (input.refundType==="full")===(left===0)),
    "Select full balance or leave at least ₹1 for a later refund.");
}

async function ownerDigest(c,scope) {
  const {rows:[actor]} = await c.query(`select pin_hash from public.hotel_staff_access where tenant_id=$1 and property_id=$2
    and hotel_slug=$3 and id=$4 and role='owner' and is_active`, [...ids(scope),scope.actor]);
  check(actor?.pin_hash,"Current owner required.",403);
  return actor.pin_hash;
}

// A lost TEST response can only be retried by the original owner, using
// the very same receipt, amount and idempotency key. No LIVE re-dispatch.
function testResume(scope,i,r) {
  const age=Date.now()-new Date(r?.created_at).getTime();
  return r?.mode==="TEST" && r.status==="unknown" && !r.provider_refund_id &&
    r.payment_id===i.provider_payment_id && String(r.actor_id)===String(scope.actor) &&
    age>=60000 && age<3600000;
}
function checkReservation(scope,i,r,input) {
  check(testResume(scope,i,r) && r.request_id===input.requestId && r.reason===input.reason &&
    Number(r.amount_minor)===input.amountMinor,"Original TEST request changed or expired. Check status.");
}
async function reserve(scope,i,input,digest,adapter) {
  const mode=input.confirmLive===true?"LIVE":"TEST";
  if(mode==="LIVE")check(await commercial.currentRelease(scope),"Commercial ordering is off. LIVE refund locked.");
  return withTenantTransaction(scope,async c => {
    const account=await commercial.lockGateway(c,scope);
    check(account?.mode===mode && account.resolution_mode==="PER_PROPERTY" && account.account_status==="ACTIVE" &&
      account.gateway_account_id===i.gateway_account_id && account.merchant_ref===i.merchant_ref &&
      account.credential_ref===i.credential_ref && account.key_id===adapter.publicKeyId &&
      account.webhook_configured && (mode==="TEST" || commercial.merchantReady(account)),
      "Merchant changed. Refresh the review.");
    const current = await loadIntent(c,scope,i.id,true);
    check(paid(current) && !current.requires_reconciliation && current.merchant_ref===i.merchant_ref &&
      current.provider_order_id===i.provider_order_id && current.provider_payment_id === i.provider_payment_id &&
      current.gateway_account_id === i.gateway_account_id && current.expected_amount_minor === i.expected_amount_minor &&
      current.credential_ref === i.credential_ref && current.order_id === i.order_id, "Payment changed. Refresh.");
    check(await ownerDigest(c,scope) === digest,"Sign in again.",403);
    const ledger=await history(c,scope,[i.id]);
    checkFundsConfirmation(ledger,input);
    check(ledger.every(r=>r.mode===mode && r.payment_id===i.provider_payment_id),"Review the original merchant.");
    const {open,refundedMinor} = summary(ledger);
    if(input.resumeTest){
      checkReservation(scope,current,open,input);
      authorizeAmount(current,input,refundedMinor);
      return open;
    }
    check(!open,"Refund in progress. Check status.");
    authorizeAmount(i,input,refundedMinor);
    const {rows:[row]} = await c.query(`insert into public.food_payment_refunds
      (tenant_id,property_id,actor_id,request_id,intent_id,order_id,payment_id,amount_minor,reason,mode)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) on conflict do nothing returning *`,
    [scope.tenantId,scope.propertyId,scope.actor,input.requestId,i.id,i.order_id,i.provider_payment_id,input.amountMinor,input.reason,
      mode]);
    check(row,"Repeated request. Refresh the review.");
    return row;
  });
}

async function reconcilePending(i,adapter,store = new PaymentIntentStore(supabase)) {
  check(["CREATED","PENDING","AUTHORIZED"].includes(i.status) && i.payment_status === "unpaid" &&
    i.order_status === "payment_pending" && !i.payment_verified_at, "Manual order review required.");
  const payments = await adapter.getOrderPayments(i.provider_order_id);
  const captured = payments.filter(p => p.status === "captured");
  check(captured.length <= 1 && !payments.some(p => p.status === "refunded"),"Conflicting payments. Manual review required.");
  if (captured.length) {
    const evidence = await adapter.getPaymentStatus(captured[0].id);
    check(typeof captured[0].id === "string" && !!captured[0].id && evidence.raw.id === captured[0].id &&
      evidence.raw.amount_refunded === 0 &&
      !evidence.raw.refund_status, "Unexpected provider response. Review payment.");
    const { finalization } = await finalizeCapturedEvidence({intent:i,evidence,store,source:"RECONCILIATION",
      evidenceContext:{gatewayOrderId:i.provider_order_id}});
    check(finalization?.ok,"Payment could not be finalized. Review the original order.");
    if (finalization.orderUpdated) await notifyPaidOrderAfterFinalization({db:supabase,intent:i});
    return "Capture verified. Order synchronized.";
  }
  const failed = findFailedGatewayPayment(payments,i);
  if (failed) {
    await store.applyWebhookDecline(i,failed.id);
    return "Decline verified. Refresh to see current order status.";
  }
  return "No confirmed capture or decline. Payment remains open.";
}

// Read only the merchant order. Do not finalize, dispatch or change the ledger.
async function inspectOpenOrder(i,binding) {
  check(["PENDING","CREATED","AUTHORIZED"].includes(i.status) && i.payment_status==="unpaid" &&
    i.order_status==="payment_pending" && !i.payment_verified_at && bound(i),"Only open payments can be inspected.");
  const adapter=reviewedBinding(i,binding,binding.mode);
  const order=await adapter.verifyAccountOrder(i);
  check(["created","attempted","paid"].includes(order?.status) &&
    Number.isSafeInteger(order.attempts) && order.attempts>=0 &&
    Number.isSafeInteger(order.amountPaid) && order.amountPaid>=0 &&
    order.amountPaid<=Number(i.expected_amount_minor),"Merchant order details unavailable.");
  return {message:"Order #"+i.order_id+" · "+binding.mode+" · "+order.status+" · "+order.attempts+
    " attempts · ₹"+(order.amountPaid/100).toFixed(2)+" paid. Read only. No changes saved."};
}

function closable(i) {
  return !i.closed_at && bound(i) && i.status==="PENDING" && !i.requires_reconciliation &&
    !i.provider_payment_id && !i.provider_status && !i.last_error_code && !i.paid_at &&
    i.order_status==="payment_pending" && i.payment_status==="unpaid" && !i.payment_verified_at &&
    !i.gateway_payment_id && i.gateway_status==="created" && i.billing_status==="not_billed" &&
    !i.kitchen_status && i.payment_currency==="INR" &&
    Math.round(Number(i.payment_amount)*100)===Number(i.expected_amount_minor);
}

async function closeTestCheckout(scope,input,getStatus) {
  const {i,digest}=await withTenantTransaction(scope,async c=>({
    i:await loadIntent(c,scope,input.intentId),digest:await ownerDigest(c,scope)
  }),{readOnly:true});
  check(await bcrypt.compare(input.currentPin,digest),"Current PIN not accepted.",403);
  check(closable(i) && String(i.order_id)===input.orderId && Number(i.expected_amount_minor)===input.amountMinor,
    "Only an unchanged, unpaid TEST checkout can be closed.");
  const gateway=await getStatus(scope);
  check(gateway.mode==="TEST" && gateway.accountId===i.gateway_account_id && gateway.credentialRef===i.credential_ref &&
    gateway.merchantRef===i.merchant_ref && gateway.perHotelFeatureEnabled && gateway.status==="ACTIVE" &&
    gateway.resolutionMode==="PER_PROPERTY" && gateway.webhookConfigured && gateway.unlinked===0,
    "Check the active TEST merchant and pending webhook events first.");
  const binding=await resolvePaymentGateway({...scope,provider:"razorpay",purpose:PURPOSES.RECONCILE,paymentIntent:i});
  const adapter=testBinding(i,binding);
  // Fresh GETs only. Neither an empty list alone nor a client-supplied
  // provider status proves the original merchant order is unattempted.
  const proof=await adapter.verifyUnattemptedTestOrder(i);
  check(proof?.status==="created" && proof.attempts===0 && proof.amountPaid===0 && proof.paymentCount===0,
    "Payment activity found. Refresh and inspect the order.");
  const evidence=require("./payment-domain").digestJson({intent:i.id,order:i.provider_order_id,
    merchant:i.merchant_ref,credential:i.credential_ref,amount:input.amountMinor,currency:i.currency,proof});
  await withTenantTransaction(scope,async c=>{
    const current=await loadIntent(c,scope,i.id,true);
    check(closable(current) && ["version","provider_order_id","order_id","merchant_ref","credential_ref",
      "gateway_account_id","expected_amount_minor"].every(k=>current[k]===i[k]),"Payment changed. Refresh.");
    // Same lock order as capture. Re-read both records under RLS before insert.
    const locked=await c.query(`select id from public.orders where tenant_id=$1 and property_id=$2 and hotel_slug=$3
      and id=$4 and status='payment_pending' and payment_status='unpaid' and gateway_order_id=$5 for update`,
      [...ids(scope),i.order_id,i.provider_order_id]);
    check(locked.rowCount===1 && await ownerDigest(c,scope)===digest,"Order or owner changed. Refresh.");
    const inserted=await c.query(`insert into public.food_test_checkout_closures
      (tenant_id,property_id,intent_id,order_id,actor_id,gateway_account_id,provider_order_id,amount_minor,evidence_digest)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict do nothing returning closed_at`,
      [scope.tenantId,scope.propertyId,i.id,i.order_id,scope.actor,i.gateway_account_id,i.provider_order_id,input.amountMinor,evidence]);
    check(inserted.rowCount===1,"Already closed. Refresh the review.");
  });
  return {message:"TEST checkout #"+i.order_id+" closed in ServeHotels. The original order and payment history are unchanged."};
}

const refusalNotices={
  balance:"Check the Online available balance in Razorpay before trying again.",
  window:"Check the refund window for this payment.",
  method:"Check this payment method's refund restrictions.",
  limit:"Check Razorpay refund limits.",
  account:"Check this merchant's refund eligibility.",
  minimum:"Check the minimum refund amount.",
  test_restriction:"Razorpay declined the TEST request. Check the TEST Online available balance, fees and payment eligibility."
};

async function confirmRefusal(scope,i,adapter,row,previous,code){
  // A 400 alone cannot release a payment. Verify the original capture and
  // every existing refund again. Never infer rejection from a missing webhook.
  const [payment,refunds]=await Promise.all([adapter.getPaymentStatus(i.provider_payment_id),adapter.listRefunds(i.provider_payment_id)]);
  validateCapturedEvidence({intent:i,evidence:payment});
  if(payment.raw.id!==i.provider_payment_id || payment.raw.captured!==true ||
    refunds.some(r=>r.receipt===row.request_id))return false;
  verifyBalance(i,payment,previous,refunds);
  return withTenantTransaction(scope,async c=>{
    const current=await loadIntent(c,scope,i.id,true);
    if(!paid(current) || current.provider_payment_id!==i.provider_payment_id ||
      current.gateway_account_id!==i.gateway_account_id || current.requires_reconciliation)return false;
    const result=await c.query(`update public.food_payment_refunds
      set status='failed',refusal_code=$7,reviewed_at=clock_timestamp()
      where tenant_id=$1 and property_id=$2 and intent_id=$3 and request_id=$4 and actor_id=$5
      and payment_id=$6 and status='unknown' and provider_refund_id is null`,
      [scope.tenantId,scope.propertyId,i.id,row.request_id,scope.actor,i.provider_payment_id,code]);
    return result.rowCount===1;
  });
}
async function action(scope,input,getStatus) {
  const refund = !!input.requestId;
  const {i,ledger,digest} = await withTenantTransaction(scope,async c => ({
    i: await loadIntent(c,scope,input.intentId), ledger: await history(c,scope,[input.intentId]),
    digest: refund ? await ownerDigest(c,scope) : null
  }),{readOnly:true});
  if (refund) {
    check(await bcrypt.compare(input.currentPin,digest),"Current PIN not accepted.",403);
    const gateway=await getStatus(scope);
    check(gateway.mode===(input.confirmLive?"LIVE":"TEST") && canRefund(i,gateway,ledger),
      "Refund locked. Check the original payment, property approval and active merchant.");
    const balance=summary(ledger);
    checkFundsConfirmation(ledger,input);
    if(input.resumeTest)checkReservation(scope,i,balance.open,input);
    else check(!balance.open,"Refund pending. Check status before another request.");
    authorizeAmount(i,input,balance.refundedMinor);
  }
  const binding=await resolvePaymentGateway({...scope,provider:"razorpay",purpose:PURPOSES.RECONCILE,paymentIntent:i});
  const mode=refund?(input.confirmLive===true?"LIVE":"TEST"):binding.mode;
  const adapter=reviewedBinding(i,binding,mode);
  check(ledger.every(r=>r.mode===mode),"Refund mode mismatch. Review the original merchant.");
  if(input.utrDigest){
    check(paid(i)&&!summary(ledger).open,"Resolve payment or refund discrepancies before comparing.");
    const matches=await settlement.compareSettlement(i,adapter,input);
    return mode+" · "+(matches?"Payment, provider payout and entered statement details match.":"No unique match. Check the reconciliation date, UTR and full payout amount.")+" No records changed.";
  }
  if (!paid(i)) return reconcilePending(i,adapter);
  const [evidence,remote] = await Promise.all([adapter.getPaymentStatus(i.provider_payment_id),adapter.listRefunds(i.provider_payment_id)]);
  check(evidence.raw.id === i.provider_payment_id && evidence.providerOrderId === i.provider_order_id &&
    evidence.amountMinor === Number(i.expected_amount_minor) && evidence.currency === i.currency &&
    ["captured","refunded"].includes(evidence.status),"Provider evidence differs. Review the original payment.");
  const { open } = summary(ledger);
  if (open && (!refund || input.resumeTest)) {
    const matches = remote.filter(r => r.receipt === open.request_id);
    if(matches.length===1){
      matchRefund(open,matches[0]);
      if(matches[0].status==="processed"){
        const updated=ledger.map(r=>r===open?{...r,status:"processed",provider_refund_id:matches[0].id}:r);
        verifyBalance(i,evidence,updated,remote);
      }
      await record(scope,open,matches[0]);
      return "Verified "+mode+" refund status: " + matches[0].status;
    }
    check(!matches.length && mode==="TEST" && testResume(scope,i,open),
      "Refund not confirmed. Do not resubmit. Check the original merchant dashboard.");
    if(!refund){
      verifyBalance(i,evidence,ledger.filter(r=>r!==open),remote);
      return {message:"No matching TEST receipt yet. Only the original request can be resumed.",
        resumeTest:{intentId:i.id,requestId:open.request_id,amountMinor:Number(open.amount_minor),reason:open.reason}};
    }
  }
  const previous=input.resumeTest?ledger.filter(r=>r!==open):ledger;
  const refunded = verifyBalance(i,evidence,previous,remote);
  if (!refund) return mode+" payment and refund balance match Razorpay. Bank settlement is separate.";
  validateCapturedEvidence({intent:i,evidence});
  check(evidence.raw.captured===true && evidence.providerPaymentId===i.provider_payment_id,
    "Original capture could not be verified.");
  authorizeAmount(i,input,refunded);
  // Reserve before sending. Never automatically retry an ambiguous response.
  const row = await reserve(scope,i,input,digest,adapter);
  try {
    if(mode==="LIVE")liveDispatches.set(row,{send:adapter.createLiveRefund,paymentId:i.provider_payment_id,
      amount:input.amountMinor,receipt:row.request_id});
    const result = mode==="TEST" ? await adapter.createTestRefund(i.provider_payment_id,input.amountMinor,row.request_id)
      : await adapter.createLiveRefund(i.provider_payment_id,input.amountMinor,row.request_id,row);
    matchRefund(row,result);
    if(result.status==="processed"){
      const [payment,refunds]=await Promise.all([adapter.getPaymentStatus(i.provider_payment_id),adapter.listRefunds(i.provider_payment_id)]);
      check(payment.raw.id===i.provider_payment_id && payment.providerOrderId===i.provider_order_id &&
        payment.amountMinor===Number(i.expected_amount_minor) && payment.currency===i.currency &&
        ["captured","refunded"].includes(payment.status),"Recheck payment status.");
      verifyBalance(i,payment,[...previous,{...row,status:"processed",provider_refund_id:result.id}],refunds);
    }
    await record(scope,row,result);
    return mode+" refund: " + result.status;
  } catch(error) {
    if(error.refusalCode && refusalNotices[error.refusalCode] &&
       await confirmRefusal(scope,i,adapter,row,previous,error.refusalCode).catch(()=>false))
      return mode+" refund declined (Razorpay HTTP 400). "+refusalNotices[error.refusalCode]+
        (mode==="TEST"?" "+error.refundNotice:"");
    if(error.refundNotice && Number.isInteger(error.providerStatus))
      return mode+" refund unconfirmed (Razorpay HTTP "+error.providerStatus+"). "+error.refundNotice+" Use Check status.";
    return "Refund outcome unconfirmed. Use Check status, do not resubmit.";
  }
}

async function attachRefunds(req,orders) {
  const orderIds = orders.filter(o => o.payment_verified_at && o.payment_status === "paid").map(o => o.id);
  if (!orderIds.length) return;
  const scope = getTenantRequestScope(req);
  const {rows} = await withTenantTransaction(scope,c => c.query(`select order_id,sum(amount_minor) amount
    from public.food_payment_refunds where tenant_id=$1 and property_id=$2 and order_id=any($3::bigint[])
      and status='processed' group by order_id`,[scope.tenantId,scope.propertyId,orderIds]),{readOnly:true});
  const amounts = new Map(rows.map(r => [String(r.order_id),Number(r.amount)/100]));
  for(const o of orders) o.confirmedRefund = amounts.get(String(o.id)) || 0;
}

function registerReview(router,getStatus) {
  const wrap = handler => async (req,res) => {
    res.set("Cache-Control","no-store");
    try {
      const result = await handler(req,owner(req));
      return res.json({success:true,...result});
    } catch(e) {
      const expected = e instanceof ReviewError;
      return res.status(expected ? e.status : 503).json({success:false,message:expected ? e.message :
        "Check the saved merchant account and refresh payment status before retrying."});
    } finally {
      if (req.body?.currentPin) req.body.currentPin = "";
    }
  };
  router.get("/review",wrap(async (req,scope) => {
    const offset = z.object({offset:z.coerce.number().int().min(0).max(1000000).default(0)}).strict().safeParse(req.query);
    check(offset.success,"Invalid review page.",400);
    return review(scope,offset.data.offset,await getStatus(scope));
  }));
  const limit = (name,max) => rateLimit({windowMs:900000,limit:max,standardHeaders:true,legacyHeaders:false,
    keyGenerator:req=> name + ":" + req.authPrincipal?.principal_id,
    message:{success:false,message:"Too many attempts. Wait 15 minutes."}});
  const closure=reconcileSchema.extend({
    orderId:z.string().regex(/^[1-9][0-9]{0,17}$/),amountMinor:z.number().int().positive().safe(),
    confirmCloseTest:z.literal(true),currentPin:z.string().regex(/^\d{4,12}$/)
  }).strict();
  router.post("/close-test",limit("close-test",5),wrap(async(req,scope)=>{
    const parsed=closure.safeParse(req.body);
    check(parsed.success,"Invalid TEST closure request.",400);
    return closeTestCheckout(scope,parsed.data,getStatus);
  }));
  router.post("/inspect",limit("inspect",30),wrap(async(req,scope)=>{
    const parsed=reconcileSchema.safeParse(req.body);
    check(parsed.success,"Invalid payment request.",400);
    const i=await withTenantTransaction(scope,c=>loadIntent(c,scope,parsed.data.intentId),{readOnly:true});
    const binding=await resolvePaymentGateway({...scope,provider:"razorpay",purpose:PURPOSES.RECONCILE,paymentIntent:i});
    return inspectOpenOrder(i,binding);
  }));
  const submit = schema => wrap(async (req,scope) => {
    const parsed = schema.safeParse(req.body);
    check(parsed.success,"Invalid payment request.",400);
    if (parsed.data.historicalOrderId) {
      return {message:await legacy.reconcileLegacy(scope,parsed.data.historicalOrderId,check)};
    }
    const result=await action(scope,parsed.data,getStatus);
    return typeof result==="string"?{message:result}:result;
  });
  const historical = z.object({historicalOrderId:z.string().regex(/^[1-9][0-9]{0,17}$/)}).strict();
  router.post("/reconcile",limit("review",60),submit(z.union([reconcileSchema,historical,settlement.schema])));
  router.post("/refund",limit("refund",6),submit(z.union([refundSchema,liveRefundSchema,resumeTestSchema])));
}
module.exports = {registerReview,attachRefunds,owner,ownerDigest,refundSchema,reconcilePending,testBinding,matchRefund,verifyBalance,
  authorizeAmount,summary,paid,reviewedBinding,record,history,loadIntent,inspectOpenOrder,consumeLiveDispatch};
