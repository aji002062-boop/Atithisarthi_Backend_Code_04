"use strict";

// Additive, unmounted factories. All credentials, sessions, admission and persistence are explicit dependencies.
const express = require("express");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DIGEST = /^[a-f0-9]{64}$/;
const HANDLE = /^test-[A-Za-z0-9_-]{8,80}$/;
const POLICY = "CONTRACT_UTC_ORIGINAL_ANCHOR_V1";
const JSON_BYTES = Symbol("provider-test-admin-json-bytes");
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const timestamp = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value));
const fault = code => Object.assign(new Error(code), { code });
function requireConfig(condition) { if (!condition) throw fault("TASK8_PROVIDER_ROUTER_CONFIGURATION_INVALID"); }
function requireResult(condition) { if (!condition) throw fault("TASK8_PROVIDER_STORE_RESULT_INVALID"); }

// Neither message, cause, SQL detail, status nor an arbitrary application-code prefix is public authority.
const ERROR_GROUPS = [
  [400, "TASK8_PROVIDER_INPUT_INVALID", ["TASK8_PROVIDER_INPUT_INVALID", "TASK8_PROVIDER_OPERATION_INVALID", "TASK8_PROVIDER_WEBHOOK_REJECTED", "TASK8_PROVIDER_BODY_REJECTED", "22023", "22P02", "23514", "23503"]],
  [401, "TASK8_PROVIDER_SESSION_REQUIRED", ["TASK8_PROVIDER_SESSION_REQUIRED", "TASK8_SESSION_REQUIRED", "TASK8_SESSION_INVALID"]],
  [401, "TASK8_PROVIDER_REAUTHENTICATION_FAILED", ["TASK8_PROVIDER_REAUTHENTICATION_FAILED", "TASK8_REAUTHENTICATION_FAILED"]],
  [403, "TASK8_PROVIDER_PLATFORM_REQUIRED", ["TASK8_PROVIDER_PLATFORM_REQUIRED", "TASK8_PLATFORM_REQUIRED"]],
  [403, "TASK8_PROVIDER_ORIGIN_REJECTED", ["TASK8_PROVIDER_ORIGIN_REJECTED"]],
  [403, "TASK8_PROVIDER_ACTION_REJECTED", ["TASK8_GRANT_REQUIRED", "TASK8_PROVIDER_ADMISSION_REJECTED", "TASK8_PROVIDER_STEPUP_INVALID", "TASK8_PROVIDER_PROJECTION_STEPUP_INVALID", "42501", "P0001"]],
  [409, "TASK8_PROVIDER_CONFLICT", ["23505", "40001", "40P01", "TASK8_PROVIDER_IDEMPOTENCY_CONFLICT", "TASK8_PROVIDER_INITIATION_EXISTS", "TASK8_PROVIDER_PROJECTION_IDEMPOTENCY_CONFLICT", "TASK8_PROVIDER_PROJECTION_SCHEDULE_EXISTS", "TASK8_PROVIDER_PROJECTION_MOCK_CAPTURE_CONFLICT"]],
  [503, "TASK8_PROVIDER_DISABLED", ["TASK8_PROVIDER_DISABLED", "TASK8_PROVIDER_PROJECTION_DISABLED", "TASK8_DISABLED"]]
];
const PUBLIC_ERRORS = new Map(ERROR_GROUPS.flatMap(([status, code, inputs]) => inputs.map(input => [input, { status, code }])));
function safeFailure(error) {
  let code;
  try { code = error?.code; } catch { /* Untrusted thrown objects cannot escape the redaction boundary. */ }
  return PUBLIC_ERRORS.get(code) || { status: 503, code: "TASK8_PROVIDER_UNAVAILABLE" };
}
function reject(res, status, code) { return res.status(status).json({ success: false, code }); }
function baseRouter(enabled) {
  const router = express.Router();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store"); res.set("X-Content-Type-Options", "nosniff");
    if (enabled !== true) return reject(res, 503, "TASK8_PROVIDER_DISABLED");
    return next();
  });
  return router;
}
function middleware(handler) {
  return (req, res, next) => {
    let called = false;
    const once = error => { if (!called) { called = true; next(error); } };
    try { Promise.resolve(handler(req, res, once)).catch(once); } catch (error) { once(error); }
  };
}
const guarded = handler => (req, res, next) => Promise.resolve().then(() => handler(req, res)).catch(next);
function finish(router) {
  router.use((_req, res) => reject(res, 404, "TASK8_PROVIDER_ROUTE_NOT_FOUND"));
  router.use((error, _req, res, _next) => { const failure = safeFailure(error); return reject(res, failure.status, failure.code); });
  return router;
}
function explicitOrigins(origins) {
  requireConfig(Array.isArray(origins) && origins.length > 0 && origins.length <= 20);
  for (const origin of origins) {
    requireConfig(typeof origin === "string" && origin.length <= 255);
    let parsed; try { parsed = new URL(origin); } catch { throw fault("TASK8_PROVIDER_ROUTER_CONFIGURATION_INVALID"); }
    requireConfig(parsed.protocol === "https:" && !parsed.username && !parsed.password && parsed.origin === origin);
  }
  return new Set(origins);
}
function bodyBoundary(req, _res, next) {
  const type = req.headers["content-type"], encoding = req.headers["content-encoding"];
  if (typeof type !== "string" || type.length > 200 || type.split(";", 1)[0].trim().toLowerCase() !== "application/json"
    || encoding !== undefined && (typeof encoding !== "string" || encoding.trim().toLowerCase() !== "identity")
    || req.body !== undefined) return next(fault("TASK8_PROVIDER_BODY_REJECTED"));
  return next();
}
function parse(parser) {
  return (req, res, next) => parser(req, res, error => next(error ? fault("TASK8_PROVIDER_BODY_REJECTED") : undefined));
}
function proofResult(value) {
  requireResult(object(value) && typeof value.token === "string" && DIGEST.test(value.token) && timestamp(value.expiresAt));
  return { token: value.token, expiresAt: value.expiresAt };
}
function intentResult(value) {
  requireResult(object(value) && UUID.test(value.intentId) && ["ready", "dispatching", "bound", "unknown", "rejected"].includes(value.state)
    && value.mode === "test" && value.entitlementChanged === false && (value.duplicate === undefined || typeof value.duplicate === "boolean"));
  return { intentId: value.intentId, state: value.state, ...(value.duplicate === undefined ? {} : { duplicate: value.duplicate }), mode: "test", entitlementChanged: false };
}
function scheduleResult(value) {
  requireResult(object(value) && UUID.test(value.scheduleId) && UUID.test(value.intentId) && typeof value.duplicate === "boolean"
    && value.policy === POLICY && value.mode === "test" && value.entitlementChanged === false && value.productionBillingEnabled === false);
  return { scheduleId: value.scheduleId, intentId: value.intentId, duplicate: value.duplicate, policy: POLICY, mode: "test", entitlementChanged: false, productionBillingEnabled: false };
}
function projectionResult(value, tenantId) {
  requireResult(object(value) && value.tenantId === tenantId && value.mode === "test" && value.billingSource === "razorpay_test"
    && value.productionBillingEnabled === false && (value.paidThrough === null || timestamp(value.paidThrough))
    && ["projectedPeriods", "heldPeriods"].every(name => Number.isSafeInteger(value[name]) && value[name] >= 0));
  return { tenantId, mode: "test", billingSource: "razorpay_test", paidThrough: value.paidThrough,
    projectedPeriods: value.projectedPeriods, heldPeriods: value.heldPeriods, productionBillingEnabled: false };
}

function createProviderTestAdminRouter({ enabled = false, workflow, requirePlatformSession, allowedOrigins, admitAdmin } = {}) {
  const router = baseRouter(enabled);
  if (enabled !== true) return finish(router);
  requireConfig(workflow && ["issueStepup", "prepare", "issueScheduleStepup", "approveSchedule", "readProjection"].every(name => typeof workflow[name] === "function")
    && typeof requirePlatformSession === "function" && typeof admitAdmin === "function");
  const origins = explicitOrigins(allowedOrigins);
  router.use(middleware(admitAdmin));
  router.use((req, _res, next) => {
    const origin = req.headers.origin;
    if (req.method === "POST" && typeof origin !== "string" || origin !== undefined && (typeof origin !== "string" || !origins.has(origin))) return next(fault("TASK8_PROVIDER_ORIGIN_REJECTED"));
    return next();
  });
  router.use(middleware(requirePlatformSession));
  router.use((req, _res, next) => {
    if (req.authPrincipal?.principal_type !== "platform_admin") return next(fault(req.authPrincipal ? "TASK8_PROVIDER_PLATFORM_REQUIRED" : "TASK8_PROVIDER_SESSION_REQUIRED"));
    if (!UUID.test(req.authSession?.session_id) || !/^[1-9][0-9]{0,18}$/.test(String(req.authSession?.version))) return next(fault("TASK8_PROVIDER_SESSION_REQUIRED"));
    return next();
  });
  const json = parse(express.json({ type: "application/json", limit: 16 * 1024, strict: true, inflate: false,
    verify: (req, _res, bytes) => { req[JSON_BYTES] = bytes.length > 0; } }));
  const endpoint = (route, method, normalize) => router.post(route, bodyBoundary, json, guarded(async (req, res) => {
    if (req[JSON_BYTES] !== true || !object(req.body)) throw fault("TASK8_PROVIDER_BODY_REJECTED");
    return res.json({ success: true, data: normalize(await workflow[method](req, req.body)) });
  }));
  endpoint("/step-up", "issueStepup", proofResult);
  endpoint("/intents", "prepare", intentResult);
  endpoint("/schedule-step-up", "issueScheduleStepup", proofResult);
  endpoint("/schedules", "approveSchedule", scheduleResult);
  router.get("/projection", guarded(async (req, res) => {
    // Parse raw query ourselves: Express's configurable query parser cannot admit duplicates or nested aliases.
    const query = new URLSearchParams(req.url.includes("?") ? req.url.slice(req.url.indexOf("?") + 1) : "");
    const values = query.getAll("tenantId");
    if ([...query.keys()].length !== 1 || values.length !== 1 || !UUID.test(values[0])) throw fault("TASK8_PROVIDER_INPUT_INVALID");
    return res.json({ success: true, data: projectionResult(await workflow.readProjection(req, { tenantId: values[0] }), values[0]) });
  }));
  return finish(router);
}

function webhookResult(value) {
  requireResult(object(value) && UUID.test(value.eventId) && ["pending", "processing", "reconciled", "quarantine", "ignored"].includes(value.state)
    && value.mode === "test" && value.entitlementChanged === false && typeof value.duplicate === "boolean");
  return { eventId: value.eventId, state: value.state, duplicate: value.duplicate, mode: "test", entitlementChanged: false };
}
function createProviderTestWebhookRouter({ enabled = false, workflow, resolveBinding, admitWebhook } = {}) {
  const router = baseRouter(enabled);
  if (enabled !== true) return finish(router);
  requireConfig(workflow && typeof workflow.ingest === "function" && typeof resolveBinding === "function" && typeof admitWebhook === "function");
  router.use(middleware(admitWebhook));
  router.post("/webhooks/:bindingHandle", (req, res, next) => {
    if (!HANDLE.test(req.params.bindingHandle)) return reject(res, 404, "TASK8_PROVIDER_WEBHOOK_NOT_FOUND");
    return next();
  }, bodyBoundary, parse(express.raw({ type: "application/json", limit: 256 * 1024, inflate: false })), guarded(async (req, res) => {
    const signature = req.headers["x-razorpay-signature"], eventId = req.headers["x-razorpay-event-id"];
    if (!Buffer.isBuffer(req.body) || req.body.length === 0 || req.body.length > 256 * 1024
      || typeof signature !== "string" || !DIGEST.test(signature) || typeof eventId !== "string" || !/^[A-Za-z0-9_-]{1,120}$/.test(eventId)
      || req.url.includes("?")) throw fault("TASK8_PROVIDER_BODY_REJECTED");
    const found = await resolveBinding(req.params.bindingHandle);
    if (found === null || found === undefined) return reject(res, 404, "TASK8_PROVIDER_WEBHOOK_NOT_FOUND");
    requireResult(object(found) && Object.keys(found).sort().join(",") === "accountId,credentialVersion"
      && typeof found.accountId === "string" && /^acc_[A-Za-z0-9]{1,80}$/.test(found.accountId)
      && typeof found.credentialVersion === "string" && /^[A-Za-z0-9._-]{1,60}$/.test(found.credentialVersion));
    const binding = Object.freeze({ accountId: found.accountId, credentialVersion: found.credentialVersion });
    const receipt = webhookResult(await workflow.ingest(binding, { rawBody: req.body, signature, eventId }));
    // The injected workflow resolves only after the inbox transaction commits. Provider retries on 503.
    return res.status(200).json({ success: true, data: receipt });
  }));
  return finish(router);
}

module.exports = { createProviderTestAdminRouter, createProviderTestWebhookRouter };
