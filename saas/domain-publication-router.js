"use strict";

// This administrative boundary is unmounted and OFF unless the hosted TEST
// installer explicitly enables it. It does not accept hostname/approval data.
const express = require("express");
const { strictAdminJson } = require("./domain-verification-router");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DIGEST = /^[a-f0-9]{64}$/;
const OPERATIONS = new Set(["preview.publish", "test.activate", "deactivate"]);
const SQL_SENTINELS = new Set(["TASK8_DOMAIN_PUBLICATION_INPUT_INVALID", "TASK8_DOMAIN_PUBLICATION_OPERATION_INVALID",
  "TASK8_DOMAIN_PUBLICATION_DOMAIN_REQUIRED", "TASK8_DOMAIN_PUBLICATION_CANONICAL_SCOPE_REQUIRED", "TASK8_DOMAIN_PUBLICATION_CANONICAL_HOST_PREFLIGHT_REQUIRED",
  "TASK8_DOMAIN_PUBLICATION_STALE", "TASK8_DOMAIN_PUBLICATION_IDEMPOTENCY_CONFLICT", "TASK8_DOMAIN_PUBLICATION_EXPIRED",
  "TASK8_DOMAIN_PUBLICATION_FRESH_OBSERVATION_REQUIRED", "TASK8_DOMAIN_PUBLICATION_HOST_CONFLICT", "TASK8_DOMAIN_PUBLICATION_INACTIVE_PREVIEW_REQUIRED",
  "TASK8_DOMAIN_PUBLICATION_OWNED_PREVIEW_REQUIRED", "TASK8_DOMAIN_PUBLICATION_OWNED_MAPPING_REQUIRED", "TASK8_DOMAIN_PUBLICATION_STEPUP_INVALID",
  "TASK8_DOMAIN_PUBLICATION_TEST_ACTIVATION_DISABLED", "TASK8_DOMAIN_PUBLICATION_LIVE_GATES_REQUIRED", "TASK8_DOMAIN_PUBLICATION_INDEPENDENT_APPROVAL_REQUIRED",
  "TASK8_DOMAIN_PUBLICATION_GATE_EVIDENCE_REQUIRED", "TASK8_DOMAIN_PUBLICATION_PROPERTY_ROUTE_EVIDENCE_REQUIRED", "TASK8_DOMAIN_PUBLICATION_REQUEST_REQUIRED",
  "TASK8_DOMAIN_PUBLICATION_SESSION_BINDING_REQUIRED"]);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const uuid = value => typeof value === "string" && UUID.test(value);
const reject = (res, status, code) => res.status(status).json({ success: false, code });
const fail = (code = "TASK8_DOMAIN_PUBLICATION_INPUT_INVALID") => Object.assign(new Error(code), { code });
const check = (value, code = "TASK8_DOMAIN_PUBLICATION_INPUT_INVALID") => { if (!value) throw fail(code); };
const exact = (value, keys) => check(object(value) && Object.keys(value).sort().join(",") === [...keys].sort().join(","));

function safeFailure(error) {
  let code;
  try {
    code = error?.code;
    if (code === "P0001" && typeof error?.message === "string" && SQL_SENTINELS.has(error.message)) code = error.message;
  } catch { /* A hostile getter is never public authority. */ }
  if (["TASK8_DOMAIN_PUBLICATION_INPUT_INVALID", "TASK8_DOMAIN_PUBLICATION_OPERATION_INVALID", "TASK8_DOMAIN_BODY_REJECTED", "22023", "22P02", "23514"].includes(code)) return [400, "TASK8_DOMAIN_PUBLICATION_INPUT_INVALID"];
  if (["TASK8_SESSION_REQUIRED", "TASK8_SESSION_INVALID", "TASK8_DOMAIN_PUBLICATION_SESSION_REQUIRED", "TASK8_DOMAIN_PUBLICATION_SESSION_BINDING_REQUIRED"].includes(code)) return [401, "TASK8_DOMAIN_PUBLICATION_SESSION_REQUIRED"];
  if (["TASK8_DOMAIN_PUBLICATION_REAUTHENTICATION_FAILED", "TASK8_DOMAIN_PUBLICATION_STEPUP_INVALID"].includes(code)) return [401, "TASK8_DOMAIN_PUBLICATION_REAUTHENTICATION_FAILED"];
  if (["TASK8_DOMAIN_PUBLICATION_DOMAIN_REQUIRED", "TASK8_DOMAIN_PUBLICATION_REQUEST_REQUIRED"].includes(code)) return [404, "TASK8_DOMAIN_PUBLICATION_NOT_FOUND"];
  if (["42501", "P0001", "TASK8_PLATFORM_REQUIRED", "TASK8_GRANT_REQUIRED", "TASK8_DOMAIN_PUBLICATION_STEPUP_INVALID", "TASK8_DOMAIN_PUBLICATION_INDEPENDENT_APPROVAL_REQUIRED",
    "TASK8_DOMAIN_PUBLICATION_GATE_EVIDENCE_REQUIRED", "TASK8_DOMAIN_PUBLICATION_PROPERTY_ROUTE_EVIDENCE_REQUIRED",
    "TASK8_DOMAIN_PUBLICATION_LIVE_GATES_REQUIRED", "TASK8_DOMAIN_PUBLICATION_TEST_ACTIVATION_DISABLED"].includes(code)) {
    return [403, "TASK8_DOMAIN_PUBLICATION_ACTION_REJECTED"];
  }
  if (["23505", "40001", "40P01", "TASK8_DOMAIN_PUBLICATION_STALE", "TASK8_DOMAIN_PUBLICATION_IDEMPOTENCY_CONFLICT", "TASK8_DOMAIN_PUBLICATION_CANONICAL_HOST_PREFLIGHT_REQUIRED",
    "TASK8_DOMAIN_PUBLICATION_EXPIRED", "TASK8_DOMAIN_PUBLICATION_HOST_CONFLICT", "TASK8_DOMAIN_PUBLICATION_FRESH_OBSERVATION_REQUIRED",
    "TASK8_DOMAIN_PUBLICATION_INACTIVE_PREVIEW_REQUIRED", "TASK8_DOMAIN_PUBLICATION_OWNED_PREVIEW_REQUIRED",
    "TASK8_DOMAIN_PUBLICATION_OWNED_MAPPING_REQUIRED"].includes(code)) return [409, "TASK8_DOMAIN_PUBLICATION_CONFLICT"];
  if (code === "TASK8_DOMAIN_PUBLICATION_DISABLED") return [503, code];
  return [503, "TASK8_DOMAIN_PUBLICATION_OUTCOME_UNCONFIRMED"];
}

const middleware = handler => (req, res, next) => {
  let called = false;
  const once = error => { if (!called) { called = true; next(error); } };
  try { Promise.resolve(handler(req, res, once)).catch(once); } catch (error) { once(error); }
};
const guarded = handler => (req, res, next) => Promise.resolve().then(() => handler(req, res)).catch(next);

function validateReceipt(value, input) {
  check(object(value) && uuid(value.requestId) && value.tenantId === input.tenantId
    && uuid(value.domainId) && (input.domainId === undefined || value.domainId === input.domainId)
    && OPERATIONS.has(value.operation) && ["prepared", "applied", "expired"].includes(value.state)
    && typeof value.propertyId === "string" && /^[1-9][0-9]{0,18}$/.test(value.propertyId) && BigInt(value.propertyId) <= 9223372036854775807n
    && typeof value.propertySlug === "string" && /^[a-z0-9](?:[a-z0-9-]{0,118}[a-z0-9])?$/.test(value.propertySlug)
    && typeof value.hostname === "string" && value.hostname.length >= 4 && value.hostname.length <= 253
    && value.hostname.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    && /[a-z]/.test(value.hostname.split(".").at(-1))
    && Number.isSafeInteger(value.effectVersion) && value.effectVersion >= 0
    && Number.isSafeInteger(value.domainRevision) && value.domainRevision >= 0
    && DIGEST.test(value.sourceDigest) && typeof value.expiresAt === "string" && Number.isFinite(Date.parse(value.expiresAt))
    && typeof value.effectCurrent === "boolean" && typeof value.canonicalActive === "boolean"
    && typeof value.testPublicationApproved === "boolean" && typeof value.duplicate === "boolean"
    && value.mode === "test" && value.productionActivationApproved === false
    && (!value.testPublicationApproved || value.operation === "test.activate" && value.state === "applied" && value.effectCurrent && value.canonicalActive),
  "TASK8_DOMAIN_PUBLICATION_RESULT_INVALID");
  const fields = ["requestId", "tenantId", "domainId", "operation", "state", "propertyId", "propertySlug", "hostname", "effectVersion",
    "domainRevision", "sourceDigest", "expiresAt", "effectCurrent", "canonicalActive", "testPublicationApproved", "duplicate"];
  return Object.freeze({ ...Object.fromEntries(fields.map(key => [key, value[key]])), mode: "test", productionActivationApproved: false });
}

function createDomainPublicationAdminRouter({ enabled = false, workflow, requirePlatformSession, allowedOrigins, admitAdmin } = {}) {
  const router = express.Router({ caseSensitive: true, strict: true });
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    res.set("X-Content-Type-Options", "nosniff");
    if (enabled !== true) return reject(res, 503, "TASK8_DOMAIN_PUBLICATION_DISABLED");
    return next();
  });
  if (enabled === true) {
    check(workflow && ["issueStepup", "prepare", "apply", "read"].every(key => typeof workflow[key] === "function")
      && typeof requirePlatformSession === "function" && typeof admitAdmin === "function"
      && Array.isArray(allowedOrigins) && allowedOrigins.length > 0 && allowedOrigins.length <= 5,
    "TASK8_DOMAIN_PUBLICATION_CONFIGURATION_INVALID");
    const origins = new Set(allowedOrigins);
    check(origins.size === allowedOrigins.length, "TASK8_DOMAIN_PUBLICATION_CONFIGURATION_INVALID");
    for (const origin of origins) {
      let parsed;
      try { parsed = new URL(origin); } catch { throw fail("TASK8_DOMAIN_PUBLICATION_CONFIGURATION_INVALID"); }
      check(typeof origin === "string" && origin.length <= 255 && parsed.protocol === "https:" && parsed.origin === origin
        && !parsed.username && !parsed.password, "TASK8_DOMAIN_PUBLICATION_CONFIGURATION_INVALID");
    }

    router.use(middleware(admitAdmin));
    router.use((req, res, next) => {
      if (typeof req.url !== "string" || req.url.length > 2048) return next(fail());
      if (!["GET", "POST"].includes(req.method)) return reject(res, 405, "TASK8_DOMAIN_PUBLICATION_METHOD_REJECTED");
      const origin = req.headers.origin;
      if (origin !== undefined && (typeof origin !== "string" || !origins.has(origin)) || req.method === "POST" && typeof origin !== "string") {
        return reject(res, 403, "TASK8_DOMAIN_PUBLICATION_ORIGIN_REJECTED");
      }
      return next();
    });
    router.use(middleware(requirePlatformSession));
    router.use((req, _res, next) => {
      if (req.authPrincipal?.principal_type !== "platform_admin" || !uuid(req.authSession?.session_id)
        || !/^[1-9][0-9]{0,18}$/.test(String(req.authSession?.version)) || BigInt(req.authSession.version) > 9223372036854775807n) {
        return next(fail("TASK8_DOMAIN_PUBLICATION_SESSION_REQUIRED"));
      }
      return next();
    });

    const raw = express.raw({ type: () => true, limit: 8192, inflate: false });
    router.use((req, _res, next) => {
      if (req.method === "GET") {
        if (req.body !== undefined || req.headers["transfer-encoding"] !== undefined
          || req.headers["content-length"] !== undefined && req.headers["content-length"] !== "0") return next(fail());
        return next();
      }
      if (req.url.includes("?") || req.body !== undefined || typeof req.headers["content-type"] !== "string"
        || req.headers["content-type"].length > 100
        || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(req.headers["content-type"])
        || req.headers["content-encoding"] !== undefined && String(req.headers["content-encoding"]).trim().toLowerCase() !== "identity") return next(fail());
      return next();
    });
    router.post("/step-up", (req, res, next) => raw(req, res, error => next(error ? fail() : undefined)), guarded(async (req, res) => {
      const input = strictAdminJson(req.body);
      exact(input, ["operation", "payload", "password"]);
      exact(input.payload, ["tenantId", "domainId", "expectedEffectVersion", "reason"]);
      check(OPERATIONS.has(input.operation) && uuid(input.payload.tenantId) && uuid(input.payload.domainId)
        && Number.isSafeInteger(input.payload.expectedEffectVersion) && input.payload.expectedEffectVersion >= 0
        && typeof input.payload.reason === "string" && input.payload.reason.trim().length >= 8 && input.payload.reason.length <= 500
        && typeof input.password === "string" && input.password.length >= 8 && input.password.length <= 256);
      const result = await workflow.issueStepup(req, input);
      check(object(result) && DIGEST.test(result.token) && typeof result.expiresAt === "string" && Number.isFinite(Date.parse(result.expiresAt)), "TASK8_DOMAIN_PUBLICATION_RESULT_INVALID");
      return res.json({ success: true, data: Object.freeze({ token: result.token, expiresAt: result.expiresAt }) });
    }));
    router.post("/requests", (req, res, next) => raw(req, res, error => next(error ? fail() : undefined)), guarded(async (req, res) => {
      const input = strictAdminJson(req.body);
      exact(input, ["operation", "payload", "idempotencyKey", "stepupToken"]);
      exact(input.payload, ["tenantId", "domainId", "expectedEffectVersion", "reason"]);
      check(OPERATIONS.has(input.operation) && uuid(input.payload.tenantId) && uuid(input.payload.domainId)
        && Number.isSafeInteger(input.payload.expectedEffectVersion) && input.payload.expectedEffectVersion >= 0
        && typeof input.payload.reason === "string" && input.payload.reason.trim().length >= 8 && input.payload.reason.length <= 500
        && typeof input.idempotencyKey === "string" && /^[A-Za-z0-9._:-]{8,120}$/.test(input.idempotencyKey)
        && typeof input.stepupToken === "string" && DIGEST.test(input.stepupToken));
      const data = validateReceipt(await workflow.prepare(req, input), input.payload);
      return res.json({ success: true, data });
    }));
    router.post("/apply", (req, res, next) => raw(req, res, error => next(error ? fail() : undefined)), guarded(async (req, res) => {
      const input = strictAdminJson(req.body);
      exact(input, ["tenantId", "requestId"]);
      check(uuid(input.tenantId) && uuid(input.requestId));
      const data = validateReceipt(await workflow.apply(req, input), input);
      return res.json({ success: true, data });
    }));
    router.get("/request", guarded(async (req, res) => {
      const query = new URLSearchParams(req.url.includes("?") ? req.url.slice(req.url.indexOf("?") + 1) : "");
      check([...query.keys()].length === 2 && ["tenantId", "requestId"].every(key => query.getAll(key).length === 1 && uuid(query.get(key))));
      const input = { tenantId: query.get("tenantId").toLowerCase(), requestId: query.get("requestId").toLowerCase() };
      const data = validateReceipt(await workflow.read(req, input), input);
      return res.json({ success: true, data });
    }));
  }
  router.use((_req, res) => reject(res, 404, "TASK8_DOMAIN_PUBLICATION_ROUTE_NOT_FOUND"));
  router.use((error, _req, res, _next) => { const [status, code] = safeFailure(error); return reject(res, status, code); });
  return router;
}

module.exports = { createDomainPublicationAdminRouter };
