"use strict";

const assert = require("node:assert/strict");
const http = require("node:http");
const { once } = require("node:events");
const { test } = require("node:test");
const { createCanaryApp, readCanaryConfig } = require("../saas/overview-canary");

const service = "canary-fixture.up.railway.app";
const main = "atithisarthibackendcode04-production.up.railway.app";
const origin = "https://atithisarthi-frontend-code.narayanpatilharda08.workers.dev";
const projectRef = "bshkrtyrykaxaypzntzv";
const overview = "/api/admin/saas/overview";
const now = Date.parse("2026-11-05T12:00:00Z");
const release = "a".repeat(40);
const token = "synthetic.valid-shaped.jwt";
const sessionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const actor = "9007199254740993";
const base = {
  RAILWAY_PUBLIC_DOMAIN: service, RAILWAY_SERVICE_NAME: "task8-overview-canary", RAILWAY_GIT_COMMIT_SHA: release, PORT: "8040",
  TASK8_OVERVIEW_CANARY_ENABLED: "true", TASK8_OVERVIEW_CANARY_EXPIRES_AT: "2026-11-05T13:00:00Z",
  TASK8_OVERVIEW_CANARY_DATABASE_URL: `postgresql://app_tenant_runtime.${projectRef}:synthetic@aws-0-example.pooler.supabase.com:6543/postgres?sslmode=verify-full`
};
const arg = ["--isolated-railway-test"];

test("canary launch defaults closed and only accepts the confirmed restricted TLS profile", () => {
  const config = readCanaryConfig(base, arg, now);
  assert.equal(config.hostname, service);
  assert.equal(config.release, release);
  assert.throws(() => readCanaryConfig(base, [], now), /TASK8_CANARY_CONFIG_REJECTED/);
  const cases = [
    { TASK8_OVERVIEW_CANARY_ENABLED: "false" }, { RAILWAY_PUBLIC_DOMAIN: main }, { RAILWAY_PUBLIC_DOMAIN: "canary-.up.railway.app" },
    { RAILWAY_SERVICE_NAME: "ordinary-api" }, { RAILWAY_GIT_COMMIT_SHA: "main" }, { PORT: "65536" },
    { TASK8_OVERVIEW_CANARY_EXPIRES_AT: "2026-11-05T14:00:01Z" }, { TASK8_OVERVIEW_CANARY_EXPIRES_AT: "2026-11-31T12:00:00Z" },
    { ACCESS_TOKEN_SECRET: "synthetic-key" }, { SUPABASE_SERVICE_ROLE_KEY: "synthetic-key" }, { TASK8_CONTROL_PLANE_ENABLED: "true" },
    { TASK8_OVERVIEW_CANARY_DATABASE_URL: base.TASK8_OVERVIEW_CANARY_DATABASE_URL.replace("verify-full", "require") },
    { TASK8_OVERVIEW_CANARY_DATABASE_URL: base.TASK8_OVERVIEW_CANARY_DATABASE_URL.replace(projectRef, "otherproject") },
    { TASK8_OVERVIEW_CANARY_DATABASE_URL: base.TASK8_OVERVIEW_CANARY_DATABASE_URL.replace("app_tenant_runtime", "postgres") },
    { TASK8_OVERVIEW_CANARY_DATABASE_URL: `${base.TASK8_OVERVIEW_CANARY_DATABASE_URL}&sslmode=disable` }
  ];
  for (const change of cases) assert.throws(() => readCanaryConfig({ ...base, ...change }, arg, now), /^Error: TASK8_CANARY_CONFIG_REJECTED$/);
  assert.doesNotThrow(() => readCanaryConfig({ ...base,
    TASK8_OVERVIEW_CANARY_DATABASE_URL: `postgresql://app_tenant_runtime:synthetic@db.${projectRef}.supabase.co/postgres?sslmode=verify-full`
  }, arg, now));
});

async function listen(t, options = {}) {
  const config = readCanaryConfig(base, arg, now);
  const relays = [], statements = [];
  const app = createCanaryApp(config, {
    now: options.now || (() => now),
    async fetchImpl(url, init) {
      relays.push({ url, init });
      const me = { success: true, adminUser: { principalType: "platform_admin", sub: actor, sessionId, email: "fixture@example.invalid" } };
      return options.relay ? options.relay() : Response.json(me);
    },
    transaction: (work, tx) => work({ async query(sql, params) {
      statements.push({ sql, params, tx });
      if (sql.includes("public.task4_validate_auth_session(")) return { rows: [{
        status: "active", principal_type: "platform_admin", principal_id: actor, session_id: sessionId, version: "2", ...options.principal
      }] };
      assert.match(sql, /SELECT saas_control\.execute\(/);
      if (options.dbError) throw options.dbError;
      return { rows: [{ result: { tenantCount: 1, productionActivationEnabled: false } }] };
    } })
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const request = ({ method = "GET", path = overview, headers = {} } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port: server.address().port, method, path,
      headers: { Host: service, Origin: origin, ...headers }, agent: false }, res => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: body ? JSON.parse(body) : null }));
    });
    req.on("error", reject);
    req.end();
  });
  return { request, relays, statements };
}

test("exact paths, method, origin, host and CORS before any identity or DB access", async t => {
  const { request, relays, statements } = await listen(t);
  const health = await request({ path: "/health" });
  assert.deepEqual(health.body, { check: "TASK8_RAILWAY_OVERVIEW_CANARY_V1", release, projectRef, acceptingRequests: true });
  const preflight = await request({ method: "OPTIONS", headers: { "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "authorization" } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers["access-control-allow-origin"], origin);
  assert.equal(preflight.headers["access-control-allow-credentials"], undefined);
  for (const action of [{ method: "POST" }, { method: "HEAD" }, { path: `${overview}?x=1` },
    { path: `${overview}/` }, { path: "/api/admin/saas/command" }, { path: "/api/auth/me" }, { path: "/api/public/hotels" }]) {
    assert.equal((await request(action)).status, 404);
  }
  for (const headers of [{ Origin: "https://unexpected.invalid" }, { Host: main }]) {
    const denied = await request({ headers });
    assert.equal(denied.status, 403);
    assert.equal(denied.headers["access-control-allow-origin"], undefined);
  }
  const anonymous = await request();
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.body.code, "TASK8_SESSION_REQUIRED");
  assert.equal(anonymous.headers["cache-control"], "no-store");
  assert.deepEqual([relays.length, statements.length], [0, 0]);
});

test("a valid existing bearer uses only the pinned /me relay, bound Task4 session and read-only SQL overview", async t => {
  const { request, relays, statements } = await listen(t);
  const result = await request({ headers: { Authorization: `Bearer ${token}` } });
  assert.equal(result.status, 200);
  assert.equal(result.headers["cache-control"], "no-store");
  assert.deepEqual(result.body.safety, { productionActivationEnabled: false, providerBillingEnabled: false, notificationDeliveryEnabled: false });
  assert.equal(relays.length, 1);
  const [{ url, init }] = relays;
  assert.equal(url, `https://${main}/api/auth/me`);
  assert.equal(init.redirect, "error");
  assert.equal(init.credentials, "omit");
  assert.deepEqual(init.headers, { Accept: "application/json", Authorization: `Bearer ${token}` });
  assert.deepEqual(statements.map(({ params, tx }) => [params, tx.readOnly]), [
    [[sessionId, "platform_admin", actor], false], [[sessionId, "2", "overview", "{}", null, null], true]
  ]);
  for (const value of [token, sessionId, actor, "fixture@example.invalid"]) assert.equal(JSON.stringify(result.body).includes(value), false);
});

test("an invalid bearer, malformed relay, mismatch and runtime OFF cannot grant HTTP access", async t => {
  for (const [options, bearer, status, code, expected] of [
    [{}, "not-a-jwt", 401, "TASK8_SESSION_REQUIRED", [0, 0]],
    [{ relay: () => Response.json({ success: false }, { status: 401 }) }, token, 401, "TASK8_SESSION_REQUIRED", [1, 0]],
    [{ relay: () => new Response("x".repeat(16385)) }, token, 503, "TASK8_SESSION_REQUIRED", [1, 0]],
    [{ principal: { principal_id: "1" } }, token, 401, "TASK8_SESSION_REQUIRED", [1, 1]],
    [{ principal: { status: "revoked" } }, token, 401, "TASK8_SESSION_REQUIRED", [1, 1]],
    [{ dbError: Object.assign(Error("TASK8_DISABLED"), { code: "P0001" }) }, token, 503, "TASK8_DISABLED", [1, 2]]
  ]) {
    const { request, relays, statements } = await listen(t, options);
    const result = await request({ headers: { Authorization: `Bearer ${bearer}` } });
    assert.equal(result.status, status);
    assert.equal(result.body.code, code);
    assert.deepEqual([relays.length, statements.length], expected);
  }
});

test("expired canary keeps health visible and returns no session or SQL access", async t => {
  const { request, relays, statements } = await listen(t, { now: () => now + 3600000 });
  assert.equal((await request({ path: "/health" })).body.acceptingRequests, false);
  const result = await request({ headers: { Authorization: `Bearer ${token}` } });
  assert.equal(result.status, 503);
  assert.equal(result.body.code, "TASK8_CANARY_EXPIRED");
  assert.deepEqual([relays.length, statements.length], [0, 0]);
});
