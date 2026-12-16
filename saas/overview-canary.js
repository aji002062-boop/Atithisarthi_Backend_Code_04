"use strict";

const http = require("node:http");
const express = require("express");
const rateLimit = require("express-rate-limit");
const { createSaasRouter } = require("./router");
const { createSaasStore } = require("./store");
const { createRestrictedRuntimePool, runAuthTransaction } = require("../utils/tenant-database");

const PROJECT = "bshkrtyrykaxaypzntzv";
const SERVICE = "task8-overview-canary";
const ORIGIN = "https://atithisarthi-frontend-code.narayanpatilharda08.workers.dev";
const MAIN_HOST = "atithisarthibackendcode04-production.up.railway.app";
const OVERVIEW = "/api/admin/saas/overview";
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const POSITIVE_BIGINT = /^[1-9][0-9]{0,18}$/;
const STAMP = "TASK8_RAILWAY_OVERVIEW_CANARY_V1";

function readCanaryConfig(source, args, now = Date.now()) {
  const deny = () => { throw Error("TASK8_CANARY_CONFIG_REJECTED"); };
  const hostname = source.RAILWAY_PUBLIC_DOMAIN;
  const release = source.RAILWAY_GIT_COMMIT_SHA;
  const expires = source.TASK8_OVERVIEW_CANARY_EXPIRES_AT;
  const deadline = Date.parse(expires);
  const port = Number(source.PORT);
  if (args.length !== 1 || args[0] !== "--isolated-railway-test" ||
      source.TASK8_OVERVIEW_CANARY_ENABLED !== "true" || source.RAILWAY_SERVICE_NAME !== SERVICE ||
      !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.up\.railway\.app$/.test(hostname) || hostname === MAIN_HOST ||
      !/^[a-f0-9]{40}$/.test(release) || !/^[1-9][0-9]{3,4}$/.test(source.PORT) || port > 65535 ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(expires) || !Number.isFinite(deadline) ||
      new Date(deadline).toISOString() !== expires.replace("Z", ".000Z") || deadline > now + 7200000) deny();

  // Refuse broad application profiles on this service, including the main service's credential names.
  for (const [name, value] of Object.entries(source)) {
    if (!value) continue;
    if (/^(?:SUPABASE_SERVICE_ROLE_KEY|SUPABASE_SECRET_KEY|JWT_SECRET|ACCESS_TOKEN_SECRET|REFRESH_TOKEN_HMAC_SECRET|DATABASE_URL|TENANT_DATABASE_URL|RAZORPAY_.+|NOTIFICATION_SMTP_.+)$/.test(name) ||
        (name.endsWith("_ENABLED") && name !== "TASK8_OVERVIEW_CANARY_ENABLED" && value === "true")) deny();
  }

  const databaseUrl = source.TASK8_OVERVIEW_CANARY_DATABASE_URL;
  try {
    const url = new URL(databaseUrl);
    const user = decodeURIComponent(url.username);
    const direct = url.hostname === `db.${PROJECT}.supabase.co` && user === "app_tenant_runtime" && ["", "5432"].includes(url.port);
    const pooled = /^[a-z0-9-]+\.pooler\.supabase\.com$/.test(url.hostname) && user === `app_tenant_runtime.${PROJECT}` &&
      ["5432", "6543"].includes(url.port);
    if (url.protocol !== "postgresql:" || !(direct || pooled) || !url.password || url.pathname !== "/postgres" || url.hash ||
        [...url.searchParams].length !== 1 || url.searchParams.get("sslmode") !== "verify-full") deny();
  } catch { deny(); }
  return Object.freeze({ hostname, port, release, deadline, databaseUrl });
}

function rejected(status = 401) { return Object.assign(Error("TASK8_CANARY_SESSION_REJECTED"), { status }); }

function canarySessions(fetchImpl, transaction) {
  return {
    async verifyAccessToken(token) {
      if (token.length > 4096 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) throw rejected();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4000);
      try {
        const response = await fetchImpl(`https://${MAIN_HOST}/api/auth/me`, {
          method: "GET", cache: "no-store", credentials: "omit", redirect: "error", signal: controller.signal,
          headers: { Accept: "application/json", Authorization: `Bearer ${token}` }
        });
        if (response.status === 401 || response.status === 403) throw rejected();
        if (response.status !== 200 || !response.body) throw rejected(503);
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let text = "";
        let bytes = 0;
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > 16384) throw rejected(503);
          text += decoder.decode(chunk.value, { stream: true });
        }
        const data = JSON.parse(text + decoder.decode());
        const principal = data?.adminUser;
        if (data?.success !== true || principal?.principalType !== "platform_admin" ||
            typeof principal.sub !== "string" || !POSITIVE_BIGINT.test(principal.sub) ||
            typeof principal.sessionId !== "string" || !UUID.test(principal.sessionId)) throw rejected();
        return { principal_type: "platform_admin", sub: principal.sub, sid: principal.sessionId.toLowerCase() };
      } catch (error) {
        throw rejected(error?.status === 401 ? 401 : 503);
      } finally {
        clearTimeout(timer);
        controller.abort();
      }
    },
    async validateSession(decoded) {
      const { rows } = await transaction(client => client.query(`
        WITH validated AS MATERIALIZED (
          SELECT public.task4_validate_auth_session($1::uuid, $2::text, $3::bigint) AS value
        )
        SELECT value->>'status' AS status, value->>'principal_type' AS principal_type,
          value->>'principal_id' AS principal_id, value->>'session_id' AS session_id, value->>'version' AS version
        FROM validated`, [decoded.sid, decoded.principal_type, decoded.sub]));
      return rows[0];
    },
    assertAccessPrincipalBinding(decoded, principal) {
      if (principal?.status !== "active" || principal.principal_type !== decoded.principal_type ||
          principal.principal_id !== decoded.sub || principal.session_id !== decoded.sid ||
          !POSITIVE_BIGINT.test(principal.version)) throw rejected();
    }
  };
}

function createCanaryApp(config, { transaction, fetchImpl = fetch, now = Date.now } = {}) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", false);
  app.set("strict routing", true);
  app.set("case sensitive routing", true);

  const sessions = canarySessions(fetchImpl, work => transaction(work, { readOnly: false }));
  // This isolated canary is authorized for the overview only. Keep the
  // main workspace's additional tenant-list read out of this restricted probe.
  const {execute} = createSaasStore(work => transaction(work, { readOnly: true }));
  const store = {execute};
  const limiter = rateLimit({ windowMs: 60000, limit: 30, standardHeaders: "draft-8", legacyHeaders: false,
    validate: { xForwardedForHeader: false } });
  const router = createSaasRouter({ config: () => ({ controlPlaneEnabled: now() < config.deadline }), sessions, store, limiter });
  app.use((req, res, next) => {
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" });
    if (req.method === "GET" && req.url === "/health") {
      return res.json({ check: STAMP, release: config.release, projectRef: PROJECT, acceptingRequests: now() < config.deadline });
    }
    if (req.url !== OVERVIEW || !["GET", "OPTIONS"].includes(req.method)) {
      return res.status(404).json({ code: "TASK8_CANARY_ROUTE_UNAVAILABLE" });
    }
    if (req.headers.host !== config.hostname || req.headers.origin !== ORIGIN || req.headers["transfer-encoding"] ||
        (req.headers["content-length"] && req.headers["content-length"] !== "0")) {
      return res.status(403).json({ code: "TASK8_CANARY_REQUEST_REJECTED" });
    }
    res.vary("Origin");
    res.set("Access-Control-Allow-Origin", ORIGIN);
    if (now() >= config.deadline) return res.status(503).json({ code: "TASK8_CANARY_EXPIRED" });
    if (req.method === "OPTIONS") {
      const headers = String(req.headers["access-control-request-headers"] || "").toLowerCase().split(",").map(h => h.trim()).filter(Boolean);
      if (req.headers["access-control-request-method"] !== "GET" || headers.some(header => header !== "authorization")) {
        return res.status(403).json({ code: "TASK8_CANARY_REQUEST_REJECTED" });
      }
      return res.set({ "Access-Control-Allow-Methods": "GET", "Access-Control-Allow-Headers": "Authorization" }).status(204).end();
    }
    next();
  });
  app.use("/api/admin/saas", router);
  return app;
}

function startCanary() {
  const config = readCanaryConfig(process.env, process.argv.slice(2));
  const pool = createRestrictedRuntimePool(config.databaseUrl, { max: 2, idleTimeoutMillis: 5000, connectionTimeoutMillis: 3000 });
  const transaction = (work, options) => runAuthTransaction(pool, work, { ...options, statementTimeoutMs: 3000 });
  const app = createCanaryApp(config, { transaction });
  const server = http.createServer({ requestTimeout: 10000, headersTimeout: 5000, keepAliveTimeout: 3000 }, app);
  server.listen(config.port, "0.0.0.0");
  const stop = () => server.close(() => pool.end().catch(() => {}));
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  server.once("error", () => { process.stderr.write("TASK8_CANARY_LISTENER_FAILED\n"); process.exitCode = 1; stop(); });
}

if (require.main === module) {
  try { startCanary(); }
  catch { process.stderr.write("TASK8_CANARY_CONFIG_REJECTED\n"); process.exitCode = 1; }
}

module.exports = { createCanaryApp, readCanaryConfig };
