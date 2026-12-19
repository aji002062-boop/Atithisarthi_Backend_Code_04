"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const {randomUUID,createHash} = require("node:crypto");
process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = "https://fixture.invalid";
process.env.SUPABASE_SERVICE_ROLE_KEY = randomUUID();
process.env.JWT_SECRET = randomUUID();
const {parseCommand} = require("../saas/protocol");
const {bindDomainProof} = require("../saas/domain-proof");
const {createRazorpayCredentialAdapter} = require("../utils/payment-gateway");
const {refundSchema,matchRefund,verifyBalance,authorizeAmount,testBinding,summary,paid,owner,reconcilePending} =
  require("../payments/owner-review");
const {attachTenantRequestContext} = require("../utils/tenant-request-context");
const tenantId=randomUUID(),domainId=randomUUID(),requestId=randomUUID(),intentId=randomUUID();
const command = (operation,payload) => parseCommand({operation,payload,idempotencyKey:randomUUID()});
test("offline receipt requires explicit confirmation, valid method, amount, contract and reference",()=>{
  const term = {tenantId,mode:"offline",method:"upi",confirmed:true,amountMinor:11800,reference:"QA-000001",
    reason:"Fictional receipt",planVersionId:randomUUID(),contractId:randomUUID()};
  assert.deepEqual(command("subscriptions.change",term).payload,term);
  for(const patch of [{method:"razorpay"},{confirmed:false},{reference:" "},{contractId:undefined},{amountMinor:12.34},
    {amountMinor:0},{productionActivation:true}]) assert.throws(()=>command("subscriptions.change",{...term,...patch}));
});
test("private website settings cannot add public flags",()=>{
  const payload={tenantId,state:"approved_for_test",reason:"Review channels",revision:4,
    release:{action:"channels",propertyId:"1",domainId,ordering:false}};
  assert.deepEqual(command("lifecycle.transition",payload).payload,payload);
  assert.throws(()=>command("lifecycle.transition",{...payload,release:{...payload.release,publish:true}}));
  assert.equal(require("../saas/config").readSaasConfig().productionActivationEnabled,false);
});
test("DNS proof only from claimed hostname, no client proof or ambiguous TXT records",async()=>{
  const token="saas-verify-"+randomUUID();
  const store={execute:async()=>({domains:[{domainId,hostname:"client.servehotels.xyz",state:"claimed"}]})};
  const verify={tenantId,domainId,simulation:false};
  assert.throws(()=>command("domains.verify",{...verify,evidenceDigest:"a".repeat(64)}));
  const cmd=command("domains.verify",verify);
  await bindDomainProof(store,{},cmd,async host=>{
    assert.equal(host,"_saas-verify.client.servehotels.xyz.");return [[token.slice(0,16),token.slice(16)]];
  });
  assert.equal(cmd.payload.evidenceDigest,createHash("sha256").update(token).digest("hex"));
  for(const records of [[],[["bad"]],[[token],[token]]])
    await assert.rejects(bindDomainProof(store,{},command("domains.verify",verify),async()=>records),/proof missing/);
  await assert.rejects(bindDomainProof(store,{},command("domains.verify",{...verify,domainId:randomUUID()})),/proof missing/);
});
test("review requires an active authorized owner with an exact property match",()=>{
  const req={authPrincipal:{role:"owner",principal_type:"hotel_staff",tenant_id:tenantId,property_id:1,
    hotel_slug:"qa-house",principal_id:"91"},staffRole:"owner",staffHotelSlug:"qa-house",staffPlan:{allowed:true},authSession:{session_id:randomUUID()}};
  attachTenantRequestContext(req,{tenantId,propertyId:"1",propertySlug:"qa-house",source:"staff"});
  assert.equal(owner(req).actor,"91");
  for(const role of ["kitchen","manager","staff","receptionist"])assert.throws(()=>owner({...req,staffRole:role}));
  assert.throws(()=>owner({...req,staffPlan:{allowed:false}}));
  req.authPrincipal.property_id=2;
  assert.throws(()=>owner(req),/Property access/);
});
const intent={provider:"razorpay",gateway_account_id:randomUUID(),merchant_ref:"m",credential_ref:"c",
  status:"PAID",expected_amount_minor:3150,provider_payment_id:"pay_fixture",provider_order_id:"order_fixture",
  currency:"INR",payment_currency:"INR",order_id:"100",payment_amount:"31.50",gateway_order_id:"order_fixture",
  payment_status:"paid",payment_verified_at:"ok",order_status:"completed",gateway_payment_id:"pay_fixture"};
const adapter={merchantRef:"m",credentialRef:"c",publicKeyId:"rzp_test_fixture"};
const binding={kind:"PER_PROPERTY",mode:"TEST",gatewayAccountId:intent.gateway_account_id,adapter};
test("rejects LIVE, cross-merchant, replaced keys, legacy and inconsistent orders",()=>{
  assert.equal(testBinding(intent,binding),adapter);
  for(const changes of [{mode:"LIVE"},{gatewayAccountId:randomUUID()},{kind:"LEGACY_GLOBAL"},
    {adapter:{...adapter,merchantRef:"wrong"}},{adapter:{...adapter,credentialRef:"next"}},{adapter:{...adapter,publicKeyId:"rzp_live_fixture"}}])
    assert.throws(()=>testBinding(intent,{...binding,...changes}));
  assert.ok(paid(intent));
  for(const patch of [{order_status:"payment_failed"},{payment_amount:"31"},{payment_status:"unpaid"},
    {gateway_transfer_id:"routed"},{gateway_payment_id:"other"}])assert.ok(!paid({...intent,...patch}));
});
test("TEST refund adapter uses paise, stable idempotency, no redirect or LIVE call",async t=>{
  const requests=[];
  t.mock.method(global,"fetch",async(url,init)=>{requests.push({url,init});return new Response('{"items":[]}',{status:200});});
  const create=keyId=>createRazorpayCredentialAdapter({...adapter,keyId,keySecret:randomUUID(),apiBaseUrl:"https://fixture.invalid/v1"});
  await assert.rejects(create("rzp_live_fixture").createTestRefund("pay_fixture",300,requestId));
  const a=create("rzp_test_fixture");
  await a.createTestRefund("pay_fixture",300,requestId);
  assert.equal(requests.length,1);
  assert.equal(requests[0].url,"https://fixture.invalid/v1/payments/pay_fixture/refund");
  const {init}=requests[0];
  assert.equal(init.redirect,"error");
  assert.equal(init.headers["X-Refund-Idempotency"],requestId);
  assert.deepEqual(JSON.parse(init.body),{amount:300,speed:"normal",receipt:requestId});
  assert.deepEqual(await a.listRefunds("pay_fixture"),[]);
});
test("refund requires exact receipt, amount, provider payment, currency and status",()=>{
  const local={request_id:requestId,payment_id:"pay_fixture",amount_minor:"300",status:"unknown"};
  const proof={receipt:requestId,id:"rfnd_qa",payment_id:"pay_fixture",amount:300,currency:"INR",status:"processed"};
  matchRefund(local,proof);
  for(const patch of [{receipt:"other"},{payment_id:"pay_other"},{currency:"USD"},{amount:301},{status:"created"}])
    assert.throws(()=>matchRefund(local,{...proof,...patch}));
  assert.throws(()=>verifyBalance(intent,{raw:{amount_refunded:0}},[local],[]));
  assert.throws(()=>verifyBalance(intent,{raw:{amount_refunded:300}},[],[proof]));
  const ledger=[{...local,status:"processed",provider_refund_id:proof.id},{...local,status:"failed"}];
  assert.equal(summary(ledger).refundedMinor,300);
  assert.equal(verifyBalance(intent,{raw:{amount_refunded:300}},ledger,[proof]),300);
});
test("prevents over-refund and repeated stale submissions",()=>{
  const req={intentId,requestId,amountMinor:2850,refundedMinor:300,currentPin:"123456",reason:"duplicate",confirmTest:true};
  assert.ok(refundSchema.safeParse(req).success);
  for (const patch of [{confirmTest:false},{hotelSlug:"other"},{currentPin:""},{amountMinor:0},{amountMinor:1.3}])
    assert.ok(!refundSchema.safeParse({...req,...patch}).success);
  authorizeAmount(intent,req,300);
  assert.throws(()=>authorizeAmount(intent,req,301));
  assert.throws(()=>authorizeAmount(intent,{...req,amountMinor:2851},300));
});
test("pending reconciliation uses provider evidence and does not downgrade an unsettled attempt",async()=>{
  const i={...intent,status:"PENDING",payment_status:"unpaid",order_status:"payment_pending",payment_verified_at:null,provider_payment_id:null};
  const p={id:"pay_fixture",status:"failed",order_id:i.provider_order_id,amount:3150,currency:"INR"};
  let rows=[p,{...p,status:"authorized"}],declines=0,captures=0;
  const a={getOrderPayments:async()=>rows,getPaymentStatus:async()=>({...adapter,provider:"razorpay",
    raw:{id:p.id,amount_refunded:0},providerOrderId:p.order_id,providerPaymentId:p.id,amountMinor:p.amount,
    currency:p.currency,status:"captured",captured:true})};
  const store={applyWebhookDecline:async()=>declines++,finalizeCaptured:async()=>{captures++;return {ok:true,orderUpdated:false};}};
  await reconcilePending(i,a,store);
  assert.equal(declines,0);
  rows=[p];await reconcilePending(i,a,store);assert.equal(declines,1);
  rows=[{...p,status:"captured"}];await reconcilePending(i,a,store);assert.equal(captures,1);
  rows.push(rows[0]);await assert.rejects(reconcilePending(i,a,store));
  assert.equal(captures,1);
});
