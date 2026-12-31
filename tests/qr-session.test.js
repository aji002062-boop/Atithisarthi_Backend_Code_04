"use strict";
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { test } = require("node:test");
const { app, links, rows, setRelease } = require("./fixtures/qr-session");
const { env } = require("../config/env");
const qr = require("../utils/secure-qr");

test("cross-site QR session survives checkout and status without exposing the session credential", async t => {
  const server = app.listen(0, "127.0.0.1");
  await require("node:events").once(server, "listening");
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port + "/api/public/qr/";
  const start = await fetch(base + links[0] + "/session", { method: "POST" });
  assert.equal(start.status, 201);
  const setCookie = start.headers.get("set-cookie");
  for (const attr of ["HttpOnly", "Secure", "SameSite=None", "Partitioned", "Path=/api/public/qr", "Max-Age=7200"]) {
    assert.ok(setCookie.split("; ").includes(attr), attr);
  }
  const cookie = setCookie.split(";")[0];
  const session = await start.json();
  assert.ok(!JSON.stringify(session).includes(cookie.split("=")[1]));
  const headers = { cookie, "Content-Type": "application/json", "X-QR-CSRF-Token": session.csrfToken };
  const payload = { clientRequestId: randomUUID(), paymentMethod: "COD", items: [{ menuItemId: "tea", quantity: 1 }] };
  const submit = (overrides = {}, table = 0, body = payload) => fetch(base + links[table] + "/orders", {
    method: "POST", headers: { ...headers, ...overrides }, body: JSON.stringify(body)
  });
  const missing = await submit({ cookie: "" });
  assert.equal(missing.status, 401);
  assert.equal((await missing.json()).code, "QR_SESSION_REQUIRED");
  assert.equal((await submit({ "X-QR-CSRF-Token": "wrong" })).status, 403);
  const other = await submit({}, 1);
  assert.equal(other.status, 401);
  assert.equal(other.headers.get("set-cookie"), null);
  assert.equal((await submit({}, 0, { ...payload, paymentMethod: "Google Pay / UPI" })).status, 409);
  setRelease("on");
  assert.equal((await submit()).status, 403);
  setRelease("cash");
  assert.equal(rows.orders.length, 0);
  const created = await submit({ cookie: "qr_order_session=stale; " + cookie });
  assert.equal(created.status, 201);
  const ref = (await created.json()).order.publicReference;
  const replay = await submit();
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).duplicate, true);
  assert.equal(rows.orders.length, 1);
  const status = value => fetch(base + "submissions/" + ref, { headers: { cookie: value } });
  const read = async () => (await (await status(cookie)).json()).order;
  assert.equal((await read()).editable, true);
  rows.orders[0].kitchen_status = "accepted";
  assert.equal((await read()).editable, false);
  rows.orders[0].kitchen_status = "new";
  // A whole-order cancellation can leave its addition row at "new".
  rows.qr_order_submissions[0].round_sequence = 2;
  rows.order_rounds = [{ hotel_slug: "fixture", order_id: rows.orders[0].id, sequence_number: 2, status: "new" }];
  rows.orders[0].kitchen_status = "served";
  assert.equal((await read()).editable, true);
  rows.orders[0].status = "cancelled";
  const cancelled = await read();
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.editable, false);
  rows.orders[0].status = rows.orders[0].kitchen_status = "new";
  rows.qr_order_submissions[0].round_sequence = 1;
  rows.qr_order_submissions[0].status = "cancelled";
  assert.equal((await read()).editable, false);
  rows.qr_order_submissions[0].status = "new";
  rows.qr_order_submissions[0].edit_expires_at = new Date(0).toISOString();
  assert.equal((await read()).editable, false);
  assert.equal((await status(cookie.replace(qr.QR_SESSION_COOKIE, "qr_order_session"))).status, 200);
  const current = rows.qr_customer_sessions[0];
  current.revoked_at = new Date().toISOString();
  assert.equal((await submit()).status, 401);
  current.revoked_at = null;
  current.expires_at = new Date(0).toISOString();
  const expired = await submit();
  assert.equal(expired.status, 401);
  assert.equal((await expired.json()).code, "QR_SESSION_INVALID");
  const cleared = expired.headers.get("set-cookie");
  assert.match(cleared, /Partitioned/);
  assert.match(cleared, /1970/);
  assert.doesNotMatch(cleared, /Max-Age=7200/);
  assert.equal(rows.orders.length, 1);
});

test("local HTTP cannot set an insecure SameSite=None or Partitioned cookie", t => {
  const previous = env.authRefreshCookieSecure;
  t.after(() => { env.authRefreshCookieSecure = previous; });
  env.authRefreshCookieSecure = false;
  const cookie = qr.getQrSessionCookieOptions();
  assert.equal(cookie.sameSite, "lax");
  assert.equal(cookie.partitioned, false);
});
