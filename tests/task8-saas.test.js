"use strict";
process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = "https://task8-tests.invalid";
process.env.SUPABASE_SERVICE_ROLE_KEY = require("node:crypto").randomBytes(32).toString("base64url");
process.env.JWT_SECRET = require("node:crypto").randomBytes(32).toString("base64url");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readSaasConfig } = require("../saas/config");
const { parseCommand } = require("../saas/protocol");
const { createSaasRouter, safeFailure } = require("../saas/router");
const { createSaasStore } = require("../saas/store");
const { createLegacyAdminFence } = require("../saas/legacy-fence");
const { canUse, createStaffEntitlementGuard, operationForRequest } = require("../saas/entitlements");
const { createMockBillingAdapter } = require("../saas/mock-billing-adapter");

const tenantId = "11111111-1111-4111-8111-111111111111";
const sessionId = "22222222-2222-4222-8222-222222222222";
const noop = (_req, _res, next) => next();
test("automatic provisioning requires a platform administrator and fresh reauthentication",async()=>{
  const body={tenantId,propertyId:"1",revision:2,preview:false,label:"orchard",password:"fake-password"};
  const run=deps=>request(createSaasRouter(deps),{method:"POST",url:"/platform-site",body});
  const deps=dependencies({compare:async()=>false});
  assert.equal((await run(deps)).body.code,"TASK8_REAUTHENTICATION_FAILED");
  deps.sessions.verifyAccessToken=()=>({principal_type:"hotel_staff"});
  assert.equal((await run(deps)).body.code,"TASK8_SESSION_REQUIRED");
  assert.equal((await run(dependencies({store:{platformContext:async()=>{throw Object.assign(Error("TASK8_GRANT_REQUIRED"),{code:"P0001"})}}}))).status,403);
});
const principal = { principal_type: "platform_admin", principal_id: "1", session_id: sessionId, version: "1", email: "admin@example.invalid" };
function dependencies(overrides = {}) {
  return { config: () => ({ controlPlaneEnabled: true }), limiter: noop, stepupLimiter: noop,
    sessions: { verifyAccessToken: () => ({ principal_type: "platform_admin" }), validateSession: async () => principal,
      assertAccessPrincipalBinding: () => true, getAdminLoginPrincipal: async () => ({ principal_id: "1", password_hash: "internal-hash" }) },
    store: { execute: async (_req, cmd) => ({ operation: cmd.operation }), stepup: async () => ({ token: "opaque-proof-token-long", expiresAt: "2026-11-03T12:00:00Z" }) },
    compare: async () => true, ...overrides };
}
function request(router, { method = "GET", url = "/overview", body = {}, authorization = "Bearer opaque-test-access" } = {}) {
  return new Promise((resolve, reject) => {
    const req = { method, url, originalUrl: url, headers: { authorization }, body };
    const res = { statusCode: 200, headers: {}, set(k, v) { this.headers[k] = v; return this; },
      status(v) { this.statusCode = v; return this; }, json(value) { resolve({ status: this.statusCode, body: value, headers: this.headers }); return this; } };
    router.handle(req, res, error => error ? reject(error) : resolve({ status: 404 }));
  });
}

test("Task8 has no production/provider/sender activation switch and defaults off", () => {
  assert.deepEqual(readSaasConfig({}), { controlPlaneEnabled: false, entitlementEnforcementEnabled: false, productionActivationEnabled: false, providerBillingEnabled: false, notificationDeliveryEnabled: false });
  assert.equal(readSaasConfig({ TASK8_CONTROL_PLANE_ENABLED: "TRUE", TASK8_PROVIDER_BILLING_ENABLED: "true" }).controlPlaneEnabled, false);
});
test("disabled routes do not authenticate or touch a database", async () => {
  const router = createSaasRouter(dependencies({ config: () => ({ controlPlaneEnabled: false }), sessions: new Proxy({}, { get() { throw new Error("unexpected access"); } }) }));
  const result = await request(router);
  assert.equal(result.status, 503); assert.equal(result.body.code, "TASK8_DISABLED"); assert.equal(result.headers["Cache-Control"], "no-store");
});
test("hotel owner and legacy token cannot enter the control plane", async () => {
  const deps = dependencies(); deps.sessions.verifyAccessToken = () => ({ principal_type: "hotel_staff" });
  assert.equal((await request(createSaasRouter(deps))).status, 403);
  deps.sessions.verifyAccessToken = () => { throw new Error("legacy invalid"); };
  assert.equal((await request(createSaasRouter(deps))).status, 401);
});
test("revoked or mismatched principal/session is denied before command execution", async () => {
  const deps = dependencies(); deps.sessions.validateSession = async () => { throw new Error("revoked"); };
  assert.equal((await request(createSaasRouter(deps))).status, 401);
  deps.sessions.validateSession = async () => principal;
  deps.sessions.assertAccessPrincipalBinding = () => { throw new Error("binding"); };
  assert.equal((await request(createSaasRouter(deps))).status, 401);
});
test("valid session gets safe dashboard and no cache", async () => {
  const result = await request(createSaasRouter(dependencies()));
  assert.equal(result.status, 200); assert.equal(result.body.safety.productionActivationEnabled, false);
  assert.deepEqual(result.body.data, { operation: "overview" });
});
test("write requests require idempotency and strict server payload shape", () => {
  const create = { operation: "tenants.create", payload: { tenantKey: "new-hotel", displayName: "New hotel", businessType: "hotel", property: { slug: "new-hotel", name: "New hotel" } } };
  assert.throws(() => parseCommand(create), /idempotency key/);
  assert.equal(parseCommand({ ...create, idempotencyKey: "create-12345678" }).payload.businessType, "hotel");
  assert.throws(() => parseCommand({ ...create, idempotencyKey: "create-12345678", payload: { ...create.payload, tenant_id: tenantId } }));
  assert.throws(() => parseCommand({ operation: "tenants.get", payload: { tenantId, password: "do-not-save" } }));
  assert.throws(() => parseCommand({ operation: "__proto__", payload: {} }));
});
test("production activation, LIVE payments, frontend price fields and unsupported outlets are rejected", () => {
  assert.throws(() => parseCommand({ operation: "lifecycle.transition", payload: { tenantId, revision: 1, state: "active", reason: "please activate" }, idempotencyKey: "transition-1234" }));
  assert.throws(() => parseCommand({ operation: "payments.record", payload: { mode: "LIVE" }, idempotencyKey: "payment-1234" }));
  assert.throws(() => parseCommand({ operation: "invoices.create", payload: { tenantId, periodStart: "2026-11-01T00:00:00Z", periodEnd: "2026-12-01T00:00:00Z", amountMinor: 1 }, idempotencyKey: "invoice-1234" }));
});
test("stepup reuses current admin identity and never passes password to store", async () => {
  let supplied;
  const deps = dependencies(); deps.store.stepup = async (_req, command) => { supplied = command; return { token: "one-use-proof-long" }; };
  const result = await request(createSaasRouter(deps), { method: "POST", url: "/step-up", body: { operation: "trials.extend", payload: { tenantId, until: "2026-12-01T00:00:00Z", reason: "authorized extension" }, password: "admin-password" } });
  assert.equal(result.status, 200);
  // Store uses only operation/payload; the transport must strip the credential.
  assert.equal(supplied.operation, "trials.extend");
  assert.equal(Object.hasOwn(supplied, "password"), false);
  assert.equal(JSON.stringify(result.body).includes("admin-password"), false);
});
test("stepup cannot switch administrator identity", async () => {
  const deps = dependencies(); deps.sessions.getAdminLoginPrincipal = async () => ({ principal_id: "2", password_hash: "internal-hash" });
  const result = await request(createSaasRouter(deps), { method: "POST", url: "/step-up", body: { operation: "trials.extend", payload: { tenantId, until: "2026-12-01T00:00:00Z", reason: "authorized extension" }, password: "admin-password" } });
  assert.equal(result.status, 401);
});
test("database errors and embedded secrets never appear in HTTP failures", () => {
  for (const error of [Object.assign(new Error("password=secret and SQL text"), { code: "P0001" }), new Error("raw session token")]) {
    const result = safeFailure(error); assert.equal(JSON.stringify(result).includes(error.message), false);
  }
});
test("store uses parameterized narrow RPC, preserving decimal BIGINT IDs", async () => {
  let captured;
  const store = createSaasStore(async (work, options) => work({ query: async (sql, params) => { captured = { sql, params, options }; return { rows: [{ result: { allowed: true } }] }; } }));
  await store.canUse({ authSession: { session_id: sessionId, version: "1" }, tenant: { id: tenantId }, property: { id: "9007199254740993" } }, "pms", "new_work");
  assert.equal(captured.params[3], "9007199254740993"); assert.equal(captured.sql.includes("9007199254740993"), false); assert.equal(captured.options.readOnly, true);
});
test("control-plane mode fences old blanket admin access without affecting default compatibility", () => {
  let next = 0, status;
  const res = { status(v) { status = v; return this; }, json() { return this; } };
  createLegacyAdminFence(() => ({ controlPlaneEnabled: false }))({}, res, () => next++);
  assert.equal(next, 1);
  createLegacyAdminFence(() => ({ controlPlaneEnabled: true }))({}, res, () => next++);
  assert.equal(next, 1); assert.equal(status, 403);
});
test("commercial entitlement never grants missing RBAC or cross-tenant access", async () => {
  const staff = { principal_type: "hotel_staff", role: "staff", tenant_id: tenantId, property_id: "1" };
  const context = { principal: staff, session: {}, tenant: { id: tenantId }, property: { id: "1" } };
  const evaluate = async () => { throw new Error("must not reach subscription"); };
  assert.equal((await canUse("pms", context, { permission: "payments.refund", evaluate })).allowed, false);
  assert.equal((await canUse("pos", { ...context, property: { id: "2" } }, { permission: "orders.manage", evaluate })).allowed, false);
});
test("expiry classifies completion, refunds, history and security separately from new work", () => {
  assert.equal(operationForRequest({ method: "PATCH", originalUrl: "/api/staff/orders/42/mark-billed" }), "complete");
  assert.equal(operationForRequest({ method: "POST", originalUrl: "/api/staff/room-booking/bookings/1/combined-checkout" }), "complete");
  assert.equal(operationForRequest({ method: "POST", originalUrl: "/api/staff/room-booking/bookings/1/refunds" }), "refund");
  assert.equal(operationForRequest({ method: "GET", originalUrl: "/api/staff/orders" }), "read");
  assert.equal(operationForRequest({ method: "POST", originalUrl: "/api/staff/logout" }), "security");
  assert.equal(operationForRequest({ method: "POST", originalUrl: "/api/staff/orders" }), "create");
});
test("entitlement enforcement fails closed and defaults to unchanged existing path", async () => {
  let next = 0, status;
  const res = { status(v) { status = v; return this; }, json() { return this; } };
  await createStaffEntitlementGuard({ config: () => ({ entitlementEnforcementEnabled: false }) })({}, res, () => next++);
  assert.equal(next, 1);
  await createStaffEntitlementGuard({ config: () => ({ entitlementEnforcementEnabled: true }) })({ method: "POST", originalUrl: "/api/staff/orders" }, res, () => next++);
  assert.equal(next, 1); assert.equal(status, 403);
});
test("independent mock billing evidence rejects tampered amount merchant mode and currency", () => {
  const adapter = createMockBillingAdapter("synthetic-task8-platform-billing-signing-secret");
  const event = { tenantId, invoiceId: tenantId, provider: "mock", mode: "test", paymentId: "mock_payment", eventId: "mock_event", amountMinor: 12345, currency: "INR", status: "captured" };
  const signature = adapter.signForLocalTest(event);
  assert.deepEqual(adapter.verifyEvidence(event, signature), event);
  assert.throws(() => adapter.verifyEvidence({ ...event, amountMinor: 12346 }, signature));
  for (const update of [{ provider: "razorpay" }, { mode: "live" }, { currency: "USD" }, { propertyMerchant: "hotel-guest" }]) assert.throws(() => adapter.verifyEvidence({ ...event, ...update }, signature));
  assert.throws(() => adapter.verifyEvidence(event, ""));
  assert.equal(adapter.providerVerified, false);
});

test("malformed onboarding fields are validation errors, not permission errors", () => {
  assert.equal(safeFailure({ code: "P0001", message: "TASK8_INVALID_FIELDS" }).status, 400);
  assert.equal(safeFailure({ code: "P0001", message: "TASK8_GRANT_REQUIRED" }).status, 403);
});

test("successful overview reads have a separate ceiling and failed requests still count", async t => {
  const express = require("express");
  const app = express();
  app.use(express.json());
  app.use(createSaasRouter(dependencies({ limiter: undefined })));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await require("node:events").once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port;
  const headers = { Authorization: "Bearer fixture", "Content-Type": "application/json" };
  const read = async () => {
    const res = await fetch(url + "/overview", { headers });
    await res.text();
    return res.status;
  };
  for (let i = 0; i < 60; i++) assert.equal(await read(), 200);
  assert.equal(await read(), 429);
  // The denied request counts against the shared failure and write budget.
  for (let i = 0; i < 60; i++) {
    const res = await fetch(url + "/command", { method: "POST", headers, body: "{}" });
    await res.text();
    assert.equal(res.status, i < 59 ? 400 : 429);
  }
});

test("existing property enrollment binds a single scope and excludes publication or owner reassignment",async()=>{
  const enrollment={propertyId:"101",slug:"legacy-garden",businessType:"restaurant",review:"b".repeat(64),
    ownerConfirmed:true,preserveAccess:true};
  const payload={tenantId,reason:"Confirmed the registered owner",enrollment};
  const cmd={operation:"lifecycle.transition",payload,password:"synthetic-only"};
  assert.deepEqual(parseCommand(cmd,{stepup:true}).payload,payload);
  for(const change of [{slug:""},{review:"bad"},{ownerConfirmed:false},{preserveAccess:false},
    {ownerId:"7"},{commercialActivation:true},{tenantId},{planVersionId:tenantId},{propertyId:"-1"}]){
    assert.throws(()=>parseCommand({...cmd,payload:{...payload,enrollment:{...enrollment,...change}}},{stepup:true}));
  }
  for(const extra of [{operations:{}},{state:"suspended"},{release:{action:"withdraw",propertyId:"101"}}])
    assert.throws(()=>parseCommand({...cmd,payload:{...payload,...extra}},{stepup:true}));
  let issued=0;
  const deps=dependencies({compare:async()=>false});
  deps.store.stepup=async()=>{issued++;return {};};
  const denied=await request(createSaasRouter(deps),{method:"POST",url:"/step-up",body:cmd});
  assert.equal(denied.status,401);assert.equal(issued,0);
  assert.equal(safeFailure({code:"P0001",message:"TASK8_ENROLLMENT_CONFLICT"}).status,409);
});

test("per-property publication requires explicit consent, enforcement and fresh administrator authentication",async()=>{
  const command={operation:"lifecycle.transition",password:"synthetic-only",payload:{
    tenantId,revision:3,state:"approved_for_test",reason:"Confirm one property",
    release:{propertyId:"1",action:"publish",domainId:tenantId,hostname:"qa.servehotels.xyz",
      ordering:false,ownerApproved:true,commercialActivation:true}}};
  let count=0;
  const check=async(enforcement,auth,expected)=>{
    const deps=dependencies({config:()=>({controlPlaneEnabled:true,entitlementEnforcementEnabled:enforcement}),compare:async()=>auth});
    deps.store.stepup=async(_req,saved)=>{count++;assert.deepEqual(saved.payload,command.payload);return {token:"synthetic-proof"};};
    const result=await request(createSaasRouter(deps),{method:"POST",url:"/step-up",body:command});
    assert.equal(result.status,expected);
  };
  await check(false,true,403);
  await check(true,false,401);
  await check(true,true,200);
  delete command.payload.release.commercialActivation;
  await check(true,true,403);
  assert.equal(count,1);
});

test("older publish requests cannot bypass the per-property switch at either endpoint",async()=>{
  const deps=dependencies();
  let calls=0;
  deps.store.stepup=deps.store.execute=async()=>{calls++;return {};};
  const router=createSaasRouter(deps);
  const cmd={operation:"lifecycle.transition",payload:{tenantId,revision:3,state:"approved_for_test",
    reason:"Check the development lock",release:{propertyId:"1",action:"publish",domainId:tenantId,
      hostname:"qa.servehotels.xyz",ordering:false,ownerApproved:true}}};
  for (const [url,fields] of [["/step-up",{password:"test-only-value"}],
    ["/command",{idempotencyKey:"release-test-locked",stepupToken:"test-only-invalid-proof"}]]) {
    const result=await request(router,{method:"POST",url,body:{...cmd,...fields}});
    assert.equal(result.status,403);
    assert.equal(result.body.code,"TASK8_PRODUCTION_ACTIVATION_FORBIDDEN");
  }
  assert.equal(calls,0);
});

test("assisted recovery binds step-up to property and digest, fails closed without proof of identity",async()=>{
  const deps=dependencies();let received;
  deps.store.issueOwnerRecovery=async(req,payload,token)=>{received={payload,token};return {expiresAt:"test"};};
  const send=body=>request(createSaasRouter(deps),{method:"POST",url:"/owner-recovery",body});
  const input={tenantId,propertyId:"1",password:"test-password"};
  assert.equal((await send(input)).status,400);
  input.identityChecked=true;
  const result=await send(input);
  assert.equal(result.status,200);assert.equal(result.headers["Cache-Control"],"no-store");
  assert.equal(received.payload.recoveryDigest,require("node:crypto").createHash("sha256").update(result.body.data.code).digest("hex"));
  assert.equal(received.token,"opaque-proof-token-long");
  assert(!JSON.stringify(received).includes(input.password));assert(!JSON.stringify(received).includes(result.body.data.code));
  deps.compare=async()=>false;assert.equal((await send(input)).status,401);
});

test("administrator creates only a disabled owner identity and never supplies a login PIN",async()=>{
  const passwords=[],digests=[];
  const deps=dependencies({credentialSecret:()=>"s".repeat(36),hash:async value=>{
    passwords.push(value);return "test-bcrypt";
  }});
  deps.store.registerOwner=async(_,v)=>{digests.push(v.credentialDigest);return {ownerId:"19",loginAvailable:false};};
  const body={tenantId,propertyId:"10",displayName:"Test owner",password:"administrator fixture",idempotencyKey:"owner-create-001"};
  const send=data=>request(createSaasRouter(deps),{method:"POST",url:"/owners",body:data});
  for(const newPin of ["111111","710629"]) assert.equal((await send({...body,newPin})).status,400);
  for(let i=0;i<2;i++){
    const response=await send(body);
    assert.equal(response.status,200);
    assert.equal(response.body.data.loginAvailable,false);
    assert.doesNotMatch(JSON.stringify(response.body),/disabled:|bcrypt|password/);
  }
  assert.equal(passwords.length,2);
  assert.match(passwords[0],/^disabled:[A-Za-z0-9_-]{43}$/);
  assert.notEqual(passwords[0],passwords[1]);
  assert.equal(digests[0],digests[1]);
  deps.compare=async()=>false;
  assert.equal((await send(body)).status,401);
  assert.equal(passwords.length,2);
});
test("private admission requires a distinct explicit approval in a private lifecycle transition",()=>{
  const settings=Object.fromEntries(["roomBooking","staffOrdering","roomService","combinedBilling","roomReports","foodReports","combinedReports"].map(k=>[k,true]));
  const request=(client,state="approved_for_test")=>parseCommand({operation:"lifecycle.transition",idempotencyKey:"client-001",
    payload:{tenantId,state,revision:1,reason:"verified property access",operations:{propertyId:"1",etag:"d".repeat(64),settings,client}}});
  const review={propertySlug:"qa-example",verified:true};
  assert.deepEqual(request(review).payload.operations.client,review);
  for(const invalid of [null,{},false,{...review,verified:false},{...review,public:true}])assert.throws(()=>request(invalid));
  assert.throws(()=>request(review,"active"));
  assert.throws(()=>request(review,"suspended"));
});
