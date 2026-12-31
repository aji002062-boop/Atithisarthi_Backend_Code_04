"use strict";
require("./fixtures/payment-env");
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "../routes/payments.js"), "utf8");
const ctx = {
  getPaymentGatewayConfig: () => ({ razorpay: { keyId: "global" } }),
  buildOrderTrackingReference: () => null,
  PaymentIntegrityError: require("../payments/payment-domain").PaymentIntegrityError
};
vm.runInNewContext(source.slice(source.indexOf("function buildIdempotentPaymentResponse("),
  source.indexOf("function findCapturedGatewayPayment(")), ctx);

test("checkout retry uses the original property's public key and never the platform key", () => {
  const adapter = { merchantRef: "property", credentialRef: "original", publicKeyId: "property-key" };
  const intent = { merchant_ref: "property", credential_ref: "original", provider_order_id: "order_original",
    hotel_slug: "fixture", expected_amount_minor: 2450, currency: "INR", status: "PENDING" };
  const result = ctx.buildIdempotentPaymentResponse(intent, { id: 1 }, {}, adapter);
  assert.equal(result.payment.keyId, "property-key");
  assert.equal(result.payment.gatewayOrderId, "order_original");
  assert.equal(result.payment.amountMinor, 2450);
  for (const changed of [{ merchantRef: "other" }, { credentialRef: "rotated" }, { publicKeyId: "" }]) {
    assert.throws(() => ctx.buildIdempotentPaymentResponse(intent, { id: 1 }, {}, { ...adapter, ...changed }),
      { code: "PAYMENT_GATEWAY_BINDING_MISMATCH" });
  }
});

const gatewaySource = fs.readFileSync(path.join(__dirname, "../routes/staff-payment-gateway.js"), "utf8");
const {gatewayTestConnectionSchema} = require("../validators/payment-gateway-admin");
function gatewayFixture(overrides = {}) {
  const routes={}, calls=[];
  const current = {configured:true, resolution_mode:"PER_PROPERTY", mode:"TEST", account_status:"ACTIVE",
    credential_ref:"v1", merchant_ref:"hotel", gateway_account_id:"merchant" };
  const scope={tenantId:"tenant", propertyId:12, propertySlug:"fixture"};
  const router = { use(){}, ...Object.fromEntries(["get","put","post","patch"].map(method=>[method,
    (url,...handlers)=>{routes[method+url]=handlers.at(-1)}]))};
  const ctx = {router, supabase:{}, env:{isProduction:false},
    commercial:{currentRelease:async()=>false,status:async()=>current},
    owner:()=>scope,ownerDigest:async()=>"hash",bcrypt:{compare:async pin=>pin==="fixture"},
    getTenantRequestScope:()=>scope,validateBody:()=>{},gatewayTestConnectionSchema,
    gatewayConfigureSchema:{},gatewayEnabledSchema:{},gatewayResolutionSchema:{},PURPOSES:{NEW_PAYMENT:"new"},
    withTenantTransaction:async (s,fn)=>fn({query:async(sql,args)=>{
      if(sql.includes("get_property_gateway_status") || sql.includes("advisory_xact_lock") ||
        sql.includes("hotel_ordering_settings")) return {rows:[current]};
      calls.push([sql,args]);return {rows:[]};
    }}),
    resolvePaymentGateway:async ({tenantId,propertyId})=>{
      assert.equal(tenantId,scope.tenantId);assert.equal(propertyId,12);
      return {kind:"PER_PROPERTY",mode:"TEST",adapter:{merchantRef:"hotel",credentialRef:"v1",
        testConnection:async()=>calls.push("read")}};
    },
    getPaymentGatewayConfig:()=>({razorpay:{}}),
    createRazorpayCredentialAdapter:()=>({testConnection:async()=>calls.push("auth")}),
    classifyGatewayAdminError:e=>({code:e.code,status:e.httpStatus||500}),...overrides};
  ctx.commercial.lockGateway=require("../payments/commercial-checkout").lockGateway;
  vm.runInNewContext(gatewaySource.slice(gatewaySource.indexOf("function firstRow("),gatewaySource.indexOf("module.exports")),ctx);
  return {ctx,current,calls,send: async (route,body)=>{
    const res={code:200,status(n){this.code=n;return this},json(data){this.body=data;return this}};
    await routes[route]({validatedBody:body},res); return res;
  }};
}
test("saved TEST uses the authenticated property, returns no secrets or account data and cannot fall back",async()=>{
  const {current,calls,send}=gatewayFixture();
  const check=()=>send("post/test-connection",{useSavedTestAccount:true});
  const ok=await check(); assert.equal(ok.code,200);
  assert.deepEqual(Object.keys(ok.body).sort(),["checkedAt","mode","provider","success"]);
  assert.deepEqual(calls,["read"]);
  for(const [key,value] of [["mode","LIVE"],["account_status","DISABLED"],["resolution_mode","LEGACY_GLOBAL"],["credential_ref","changed"]]){
    const old=current[key];current[key]=value;
    assert.equal((await check()).code,409);current[key]=old;
  }
  assert.deepEqual(calls,["read"]);
  assert(!gatewayTestConnectionSchema.safeParse({useSavedTestAccount:true,propertyId:23}).success);
});
test("LIVE remains blocked with activation off even if the host runs production software",async()=>{
  for(const production of [false,true]){
    const {send,calls}=gatewayFixture({env:{isProduction:production}});
    const body={mode:"LIVE",keyId:"rzp_live_fixture",keySecret:"example-value",webhookSecret:"another-value"};
    assert.equal((await send("put/",body)).code,409);
    assert.equal(body.keySecret,"");assert.equal(body.webhookSecret,"");assert.equal(calls.length,0);
  }
});
test("LIVE setup requires PIN, explicit confirmation, online checkout off and a separate staged account",async()=>{
  let on=true,complete=false;
  const {send,calls,current}=gatewayFixture({env:{isProduction:true},
    commercial:{currentRelease:async()=>true,status:async()=>current},
    fetchHotelOrderingSettings:async()=>({secureOnlinePaymentEnabled:on}),
    readGatewayEvidence:async()=>({}),verifiedTestCycle:()=>complete,
    reviewAccount:async row=>({accountId:row.gateway_account_id,credentialRef:row.credential_ref})});
  const payload=()=>({mode:"LIVE",keyId:"rzp_live_fixture",keySecret:"example-value",webhookSecret:"another-value",provider:"razorpay",currentPin:"fixture"});
  assert.equal((await send("put/",{...payload(),confirmLive:true})).code,409);
  on=false;
  assert.equal((await send("put/",payload())).code,409);
  assert.equal((await send("put/",{...payload(),confirmLive:true,currentPin:"wrong"})).code,403);
  assert.equal(calls.length,0);
  assert.equal((await send("put/",{...payload(),confirmLive:true})).code,409);
  assert.deepEqual(calls,["auth"]);
  calls.length=0;complete=true;
  assert.equal((await send("put/",{...payload(),confirmLive:true})).code,200);
  assert.equal(calls.length,3);assert.equal(calls[0],"auth");assert.equal(calls[1][1][1],"LIVE");
  assert.match(calls[2][0],/set_property_gateway_enabled\(false/);
  assert.equal(calls[1][1][8],null);
});

test("a fresh merchant can stage LIVE keys and only the owner may enable the exact confirmed webhook",async()=>{
  const {send,calls,current}=gatewayFixture({
    commercial:{currentRelease:async()=>true,status:async()=>current},
    fetchHotelOrderingSettings:async()=>({secureOnlinePaymentEnabled:false})});
  Object.assign(current,{configured:false,resolution_mode:"LEGACY_GLOBAL",mode:null,credential_ref:null});
  const body={mode:"LIVE",provider:"razorpay",keyId:"rzp_live_fixture",keySecret:"example-value",
    webhookSecret:"another-value",currentPin:"fixture",confirmLive:true};
  assert.equal((await send("put/",body)).code,201);
  assert.equal(body.currentPin,"");
  assert.match(calls[2][0],/resolution\('PER_PROPERTY'/);
  assert.match(calls[3][0],/gateway_enabled\(false/);
  Object.assign(current,{configured:true,resolution_mode:"PER_PROPERTY",mode:"LIVE",
    account_status:"DISABLED",credential_ref:"v2",webhook_configured:true});
  const consent={enabled:true,credentialRef:"v2",currentPin:"fixture",confirmWebhook:true};
  calls.length=0;
  for(const patch of [{currentPin:"wrong"},{confirmWebhook:false},{credentialRef:"replaced"}])
    assert.equal((await send("patch/enabled",{...consent,...patch})).code,403);
  assert.equal((await send("patch/resolution",{resolutionMode:"LEGACY_GLOBAL"})).code,409);
  assert.equal(calls.length,0);
  assert.equal((await send("patch/enabled",consent)).code,200);
  assert.equal(calls.length,1);
});

test("only definite provider refusals allow a new checkout attempt", async t => {
  const { createRazorpayCredentialAdapter } = require("../utils/payment-gateway");
  const adapter = createRazorpayCredentialAdapter({ keyId: "rzp_test_fixture", keySecret: "fixture",
    merchantRef: "merchant", credentialRef: "v1", apiBaseUrl: "https://example.invalid" });
  const create = () => adapter.createPaymentOrder({ amountMinor: 3150, receipt: "fixture" });
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("private"); });
  await assert.rejects(create(), { code: "PROVIDER_NETWORK_ERROR", uncertain: true });
  for (const status of [400, 401, 403, 422, 429, 408, 502, 200]) {
    fetch.mock.mockImplementation(async () => ({ status, ok: status === 200,
      json: async () => ({ error: "private" }) }));
    const refused = [400, 401, 403, 422, 429].includes(status);
    await assert.rejects(create(), error => {
      assert.equal(error.code, refused ? "PROVIDER_ORDER_REJECTED" : "PROVIDER_OUTCOME_UNKNOWN");
      assert.equal(!!error.uncertain, !refused);
      assert.doesNotMatch(error.message, /private/);
      return true;
    });
  }
  fetch.mock.mockImplementation(async () => ({ ok: true, status: 200, json: async () => ({id:"order_ok"}) }));
  assert.equal((await create()).gatewayOrderId, "order_ok");
});

test("a refusal can only close a pending unlinked intent in the same property", async () => {
  const { PaymentIntentStore } = require("../payments/payment-intent-store");
  const filters = {};
  let changes;
  const query = { update(v){ changes=v;return this; }, eq(k,v){ filters[k]=v;return this; },
    is(k,v){return this.eq(k,v)}, select(){return this}, maybeSingle:async()=>({data:null}) };
  const store = new PaymentIntentStore({from:table=>{assert.equal(table,"payment_intents");return query}});
  assert.equal(await store.markCreationRejected({id:1,hotel_slug:"alpha"}), false);
  assert.equal(changes.status,"FAILED");
  assert.equal(changes.last_error_code,"PROVIDER_ORDER_REJECTED");
  assert.deepEqual(filters,{id:1,hotel_slug:"alpha",status:"PENDING",provider_order_id:null,
    business_order_id:null,provider_payment_id:null,requires_reconciliation:false});
});

test("website sends safe refusal once and on replay, but preserves uncertain claims",async()=>{
  const start = source.indexOf("let paymentIntent = intentResult.intent;");
  const end = source.indexOf("paymentIntent = await paymentIntentStore.attachProviderOrder",start);
  assert.ok(start>0 && end>start);
  for (const scenario of ["rejected","replayed","timeout","raced"]) {
    const calls=[];
    const intent={id:1,hotel_slug:"alpha"};
    const replay=scenario==="replayed";
    if(replay) Object.assign(intent,{status:"FAILED",last_error_code:"PROVIDER_ORDER_REJECTED"});
    const scope = {
      intentResult:{intent,reused:replay}, commercialCheckout:false,config:{currency:"INR"},amountMinor:3150,receipt:"fixture",
      paymentNotes:{},paymentRouteTransfer:{},paymentLogMeta:{},logger:{warn(){}},
      res:{status(code){this.code=code;return this},json(body){return {code:this.code,body}}},
      paymentIntentStore:{claimProviderCreation:async()=>intent,
        assertCheckoutOpen:require("../payments/payment-intent-store").PaymentIntentStore.prototype.assertCheckoutOpen,
        markCreationRejected:async()=>{calls.push("reject");return scenario!=="raced"},
        markReconciliationRequired:async()=>{calls.push("hold")}},
      adapter:{createPaymentOrder:async()=>{calls.push("create");throw Object.assign(new Error("private"),
        {code:scenario==="timeout"?"PROVIDER_TIMEOUT":"PROVIDER_ORDER_REJECTED"})}}
    };
    const result=await vm.runInNewContext(source.slice(source.indexOf("function sendCreationRejected("),
      source.indexOf("function buildIdempotentPaymentResponse("))+
      "(async()=>{"+source.slice(start,end).trimEnd().replace(/try\s*\{$/,"")+"})()",scope);
    assert.deepEqual(calls,replay?[]:scenario==="timeout"?["create","hold"]:["create","reject"]);
    assert.doesNotMatch(JSON.stringify(result), /private/);
    if (scenario==="timeout" || scenario==="raced") {
      assert.equal(result.code,202);assert.equal(result.body.requiresReconciliation,true);
    } else {
      assert.equal(result.code,503);assert.equal(result.body.code,"PAYMENT_INIT_REJECTED");
    }
  }
});

function declineFixture(payments) {
  const writes = [], routes = {};
  const intent = { id:"original", hotel_slug:"fixture", status:"PENDING", currency:"INR",
    provider_order_id:"order_1", expected_amount_minor:3150 };
  const scope = {
    router:{post:(name,_,fn)=>{routes[name]=fn;}}, validateBody:()=>{}, paymentReconcileSchema:{},paymentFailureSchema:{},
    getPaymentLogMeta:()=>({}),getPaymentGatewayConfig:()=>({}),ensurePublicHotelAccess:async()=>true,
    PURPOSES:{RECONCILE:"reconcile"},resolvePaymentGateway:async()=>({adapter:{getOrderPayments:async()=>payments}}),
    findFailedGatewayPayment:require("../payments/payment-domain").findFailedGatewayPayment,
    normalizeOptionalText:value=>value, paymentIntentStore:{findForVerification:async()=>intent,
      assertCheckoutOpen:require("../payments/payment-intent-store").PaymentIntentStore.prototype.assertCheckoutOpen,
      applyNonFinalState:async (row,status,id)=>{writes.push([status,id]);return {...row,status:"FAILED",provider_payment_id:id};}},
    markLinkedOrderPaymentFailed:async body=>{writes.push(body.gatewayPaymentId);return {updated:true,reason:"updated"};}
  };
  vm.runInNewContext(source.slice(source.indexOf("function findCapturedGatewayPayment("),
    source.indexOf("async function createPendingGatewayLinkedOrder(")) +
    source.slice(source.indexOf("async function reconcileGatewayOrder("),source.indexOf("module.exports")),scope);
  return {writes,send:async (route)=>{
    const res={json:body=>{res.body=body;}};
    await routes[route]({validatedBody:{hotelSlug:"fixture",orderId:"101",gatewayOrderId:"order_1",gatewayPaymentId:"client_claim"}},res);
    return res.body;
  }};
}
const failed = {id:"real_attempt",order_id:"order_1",currency:"INR",amount:3150,status:"failed",captured:false};
test("failed payment is reconciled to the provider ID for current and older browser clients",async()=>{
  for (const route of ["/fail","/reconcile"]) {
    const fixture=declineFixture([failed]);
    assert.equal((await fixture.send(route)).payment.status,"failed");
    assert.deepEqual(fixture.writes,[["failed","real_attempt"],"real_attempt"]);
  }
});
test("browser failure cannot settle other orders, mismatches, missing or in-progress attempts",async()=>{
  for(const payments of [[],[{...failed,amount:1}],[{...failed,currency:"USD"}],[{...failed,order_id:"other"}],
    [failed,{...failed,status:"authorized"}],[failed,{...failed,status:"created"}]]) {
    const fixture=declineFixture(payments);
    assert.ok(["pending","authorized"].includes((await fixture.send("/fail")).payment.status));
    assert.deepEqual(fixture.writes,[]);
  }
});
