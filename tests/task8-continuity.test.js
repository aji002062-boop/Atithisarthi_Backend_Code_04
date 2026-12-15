"use strict";
process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = "https://task8-continuity.invalid";
process.env.SUPABASE_SERVICE_ROLE_KEY = require("node:crypto").randomBytes(32).toString("base64url");
process.env.JWT_SECRET = require("node:crypto").randomBytes(32).toString("base64url");
const { test } = require("node:test"), assert = require("node:assert/strict");
const { operationForRequest, CONTINUITY_ROUTES, canUse } = require("../saas/entitlements");
const routes = require("../utils/staff-route-permissions");

for (const [route, expected] of Object.entries(CONTINUITY_ROUTES)) {
  test("commercial expiry preserves " + route, () => {
    const [method, path] = route.split(" ");
    assert.equal(routes.some(entry => entry.startsWith(route + " ")), true);
    const actual = path.replace(/:[^/]+/g, "123");
    assert.equal(operationForRequest({ method, originalUrl: actual + "?tenantId=forged" }), expected);
  });
}
test("financial-looking unknown routes never acquire an expiry exception", () => {
  for (const path of ["/api/staff/future/status", "/api/staff/future/payments", "/api/staff/future/refunds", "/api/staff/future/mark-paid"]) assert.equal(operationForRequest({ method: "POST", originalUrl: path }), "create");
});
test("new orders rooms bookings and tables remain commercial admissions", () => {
  for (const path of ["/api/staff/orders", "/api/staff/orders/1/items", "/api/staff/room-service-orders", "/api/staff/room-booking/bookings", "/api/staff/room-management/rooms", "/api/staff/tables"]) assert.equal(operationForRequest({ method: "POST", originalUrl: path }), "create");
});
test("notification gateway tax and billing configuration have explicit configure policy", () => {
  for (const [method, path] of [["PATCH", "/api/staff/ordering-settings/payment-methods"], ["PUT", "/api/staff/payment-gateway"], ["PUT", "/api/staff/room-management/tax/settings"], ["PUT", "/api/staff/room-checkout-bill/format"]]) assert.equal(operationForRequest({ method, originalUrl: path }), "configure");
});
test("operational completion still cannot bypass scoped RBAC", async () => {
  let evaluated = false;
  const decision = await canUse("continuity", { principal: { principal_type: "hotel_staff", role: "staff", tenant_id: "t", property_id: "1" }, session: {}, tenant: { id: "t" }, property: { id: "1" } },
    { permission: "payments.refund", operation: "refund", evaluate: async () => { evaluated = true; return { allowed: true }; } });
  assert.equal(decision.allowed, false); assert.equal(evaluated, false);
});

test("live kitchen events stop on a revoked managed subscription", async t => {
  const { EventEmitter } = require("node:events");
  const { subscribeToNotificationEvents, publishOrderChange } = require("../utils/notification-live");
  const request = new EventEmitter(), notices = [];
  const response = {
    write(chunk) { if (chunk.includes("order_changed")) notices.push(chunk); },
    end() { this.writableEnded=true; request.emit("close"); }
  };
  let active = true;
  t.after(subscribeToNotificationEvents({request,response,context:{
    hotelSlug:"scoped",canUseFood:true,stillAuthorized:async()=>active
  }}));
  publishOrderChange("scoped");
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(notices.length,1);
  active=false;
  publishOrderChange("scoped");
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(response.writableEnded,true);
  assert.equal(notices.length,1);
});

test("private read and cross-module access follow current capabilities", () => {
  const { allowed } = require("../saas/private-owner");
  const { requirements } = require("../saas/entitlements");
  const sub={contract:{capabilities:{pos:true,pms:false}}};
  assert.equal(allowed(sub,"pms","read"),false);
  assert.equal(allowed(sub,"pos","read"),true);
  assert.deepEqual(requirements({url:"/api/staff/room-service-orders"},"orders.manage"),["pos","pms"]);
  assert.deepEqual(requirements({url:"/api/staff/reports/business",query:{type:"combined"}},"reports.read"),["reporting","pms","pos"]);
});
