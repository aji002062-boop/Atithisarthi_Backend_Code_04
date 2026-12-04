"use strict";

// Explicit, default-OFF admin boundary. Uses the shared backend-local strict
// parser; no environment, credentials, pool, provider client or worker is loaded.
const express = require("express");
const { strictAdminJson } = require("./domain-verification-router");
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const DIGEST = /^[a-f0-9]{64}$/;
const fault = code => Object.assign(new Error(code), { code });
const check = (condition, code = "TASK8_PROVIDER_RECOVERY_INPUT_INVALID") => { if (!condition) throw fault(code); };
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const reject = (res, status, code) => res.status(status).json({ success: false, code });
function middleware(handler) {
  return (req, res, next) => {
    let called = false; const once = error => { if (!called) { called = true; next(error); } };
    try { Promise.resolve(handler(req, res, once)).catch(once); } catch (error) { once(error); }
  };
}
const guarded = handler => (req, res, next) => Promise.resolve().then(() => handler(req, res)).catch(next);
function safeFailure(error) {
  let code; try { code = error?.code; } catch { /* Redaction includes hostile error getters. */ }
  if (["TASK8_PROVIDER_RECOVERY_INPUT_INVALID", "TASK8_PROVIDER_RECOVERY_BODY_REJECTED", "22023", "22P02", "23514", "23503"].includes(code)) return [400, "TASK8_PROVIDER_RECOVERY_INPUT_INVALID"];
  if (["TASK8_SESSION_REQUIRED", "TASK8_SESSION_INVALID", "TASK8_PROVIDER_RECOVERY_SESSION_REQUIRED"].includes(code)) return [401, "TASK8_PROVIDER_RECOVERY_SESSION_REQUIRED"];
  if (["TASK8_REAUTHENTICATION_FAILED", "TASK8_PROVIDER_RECOVERY_REAUTHENTICATION_FAILED"].includes(code)) return [401, "TASK8_PROVIDER_RECOVERY_REAUTHENTICATION_FAILED"];
  if (code === "TASK8_PROVIDER_RECOVERY_ORIGIN_REJECTED") return [403, code];
  if (["TASK8_PLATFORM_REQUIRED", "TASK8_GRANT_REQUIRED", "TASK8_PROVIDER_RECOVERY_STEPUP_INVALID", "42501", "P0001"].includes(code)) return [403, "TASK8_PROVIDER_RECOVERY_ACTION_REJECTED"];
  if (["23505", "40001", "40P01", "TASK8_PROVIDER_RECOVERY_IDEMPOTENCY_CONFLICT", "TASK8_PROVIDER_RECOVERY_STALE"].includes(code)) return [409, "TASK8_PROVIDER_RECOVERY_CONFLICT"];
  if (["TASK8_PROVIDER_RECOVERY_DISABLED", "TASK8_PROVIDER_DISABLED", "TASK8_DISABLED"].includes(code)) return [503, "TASK8_PROVIDER_RECOVERY_DISABLED"];
  return [503, "TASK8_PROVIDER_RECOVERY_OUTCOME_UNCONFIRMED"];
}
function timestamp(value) { return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value)); }
function proof(value) {
  check(object(value) && typeof value.token === "string" && DIGEST.test(value.token) && timestamp(value.expiresAt), "TASK8_PROVIDER_RECOVERY_STORE_RESULT_INVALID");
  return { token: value.token, expiresAt: value.expiresAt };
}
function receipt(value, requestId) {
  check(object(value) && typeof value.requestId === "string" && UUID.test(value.requestId) && (!requestId || requestId === value.requestId)
    && typeof value.intentId === "string" && UUID.test(value.intentId) && ["pending", "expired", "resolved", "held"].includes(value.state)
    && (value.reasonCode === null || typeof value.reasonCode === "string" && /^TASK8_PROVIDER_RECOVERY_[A-Z_]{1,80}$/.test(value.reasonCode))
    && (value.providerSubscriptionId === null || typeof value.providerSubscriptionId === "string" && /^sub_[A-Za-z0-9]{1,80}$/.test(value.providerSubscriptionId))
    && typeof value.duplicate === "boolean" && value.mode === "test" && value.fundsMoved === false && value.entitlementsChanged === false
    && value.productionActivation === false, "TASK8_PROVIDER_RECOVERY_STORE_RESULT_INVALID");
  return { requestId: value.requestId, intentId: value.intentId, state: value.state, reasonCode: value.reasonCode,
    providerSubscriptionId: value.providerSubscriptionId, duplicate: value.duplicate, mode: "test", fundsMoved: false, entitlementsChanged: false, productionActivation: false };
}
function disposition(value) {
  check(object(value) && typeof value.dispositionId === "string" && UUID.test(value.dispositionId) && typeof value.holdId === "string" && UUID.test(value.holdId)
    && ["retain_hold", "external_action_required", "linked_invoice_recorded"].includes(value.disposition)
    && (value.disposition === "linked_invoice_recorded" ? typeof value.invoiceId === "string" && UUID.test(value.invoiceId) : value.invoiceId === null)
    && value.mode === "test" && value.fundsMoved === false && value.entitlementsChanged === false && value.holdReleased === false
    && value.productionActivation === false, "TASK8_PROVIDER_RECOVERY_STORE_RESULT_INVALID");
  return { dispositionId: value.dispositionId, holdId: value.holdId, disposition: value.disposition, invoiceId: value.invoiceId,
    mode: "test", fundsMoved: false, entitlementsChanged: false, holdReleased: false, productionActivation: false };
}
function createProviderRecoveryAdminRouter({ enabled = false, workflow, requirePlatformSession, allowedOrigins, admitAdmin } = {}) {
  const router = express.Router();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store"); res.set("X-Content-Type-Options", "nosniff");
    if (enabled !== true) return reject(res, 503, "TASK8_PROVIDER_RECOVERY_DISABLED"); return next();
  });
  if (enabled === true) {
    check(workflow && ["issueStepup", "resolveUnknown", "disposeHold", "readRequest"].every(key => typeof workflow[key] === "function")
      && typeof requirePlatformSession === "function" && typeof admitAdmin === "function"
      && Array.isArray(allowedOrigins) && allowedOrigins.length >= 1 && allowedOrigins.length <= 5, "TASK8_PROVIDER_RECOVERY_ROUTER_CONFIGURATION_INVALID");
    const origins = new Set();
    for (const origin of allowedOrigins) {
      let parsed; try { parsed = new URL(origin); } catch { throw fault("TASK8_PROVIDER_RECOVERY_ROUTER_CONFIGURATION_INVALID"); }
      check(typeof origin === "string" && origin.length <= 255 && parsed.protocol === "https:" && !parsed.username && !parsed.password && parsed.origin === origin,
        "TASK8_PROVIDER_RECOVERY_ROUTER_CONFIGURATION_INVALID"); origins.add(origin);
    }
    check(origins.size === allowedOrigins.length, "TASK8_PROVIDER_RECOVERY_ROUTER_CONFIGURATION_INVALID");
    router.use(middleware(admitAdmin));
    router.use((req, res, next) => {
      check(typeof req.url === "string" && req.url.length <= 2048);
      if (!["GET", "POST"].includes(req.method)) return reject(res, 405, "TASK8_PROVIDER_RECOVERY_METHOD_REJECTED");
      const origin = req.headers.origin;
      if (origin !== undefined && (typeof origin !== "string" || !origins.has(origin)) || req.method === "POST" && origin === undefined) return reject(res, 403, "TASK8_PROVIDER_RECOVERY_ORIGIN_REJECTED");
      next();
    });
    router.use(middleware(requirePlatformSession));
    router.use((req, _res, next) => {
      check(req.authPrincipal?.principal_type === "platform_admin" && typeof req.authSession?.session_id === "string" && UUID.test(req.authSession.session_id)
        && /^[1-9][0-9]{0,18}$/.test(String(req.authSession?.version)) && BigInt(req.authSession.version) <= 9223372036854775807n,
      "TASK8_PROVIDER_RECOVERY_SESSION_REQUIRED"); next();
    });
    const raw = express.raw({ type: () => true, limit: 8192, inflate: false });
    const parse = (req, res, next) => {
      if (req.method !== "POST") return next();
      const type = req.headers["content-type"], encoding = req.headers["content-encoding"];
      if (req.body !== undefined || typeof type !== "string" || type.length > 200 || type.split(";", 1)[0].trim().toLowerCase() !== "application/json"
        || encoding !== undefined && encoding !== "identity") return next(fault("TASK8_PROVIDER_RECOVERY_BODY_REJECTED"));
      raw(req, res, error => {
        if (error) return next(fault("TASK8_PROVIDER_RECOVERY_BODY_REJECTED"));
        try { req.body = strictAdminJson(req.body); next(); } catch { next(fault("TASK8_PROVIDER_RECOVERY_BODY_REJECTED")); }
      });
    };
    router.use(parse);
    router.post("/step-up", guarded(async (req, res) => res.json({ success: true, data: proof(await workflow.issueStepup(req, req.body)) })));
    router.post("/unknown-resolutions", guarded(async (req, res) => res.json({ success: true, data: receipt(await workflow.resolveUnknown(req, req.body)) })));
    router.post("/hold-dispositions", guarded(async (req, res) => res.json({ success: true, data: disposition(await workflow.disposeHold(req, req.body)) })));
    router.get("/requests", guarded(async (req, res) => {
      check(req.body === undefined && req.headers["transfer-encoding"] === undefined && (req.headers["content-length"] === undefined || req.headers["content-length"] === "0"));
      const query = new URLSearchParams(req.url.includes("?") ? req.url.slice(req.url.indexOf("?") + 1) : "");
      check([...query.keys()].length === 2 && ["tenantId", "requestId"].every(key => query.getAll(key).length === 1 && UUID.test(query.get(key))));
      const input = { tenantId: query.get("tenantId").toLowerCase(), requestId: query.get("requestId").toLowerCase() };
      res.json({ success: true, data: receipt(await workflow.readRequest(req, input), input.requestId) });
    }));
  }
  router.use((_req, res) => reject(res, 404, "TASK8_PROVIDER_RECOVERY_ROUTE_NOT_FOUND"));
  router.use((error, _req, res, _next) => { const [status, code] = safeFailure(error); return reject(res, status, code); });
  return router;
}

module.exports = { createProviderRecoveryAdminRouter };
