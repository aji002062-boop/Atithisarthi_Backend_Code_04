"use strict";

// Unmounted and OFF unless explicitly composed. No pool, credentials, DNS,
// application startup or worker implementation is imported by this boundary.
const express = require("express");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STATES = ["pending", "checking", "verified", "held", "failed", "superseded", "expired"];
const FLAGS = ["ownershipVerified", "publicAddressesVerified", "ingressVerified", "tlsReady", "frontendBuildVerified"];
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const uuid = value => typeof value === "string" && UUID.test(value);
const sessionVersion = value => typeof value === "number" ? Number.isSafeInteger(value) && value > 0
  : typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
const fault = code => Object.assign(new Error(code), { code });
function check(condition, code = "TASK8_DOMAIN_INPUT_INVALID") { if (!condition) throw fault(code); }
function exact(value, keys) { check(object(value) && Object.keys(value).sort().join(",") === [...keys].sort().join(",")); }
function timestamp(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(Date.parse(value)).toISOString().replace(".000Z", "Z") === value.replace(".000Z", "Z");
}
function hostname(value) {
  return typeof value === "string" && value.length >= 4 && value.length <= 253 && value.includes(".")
    && value.split(".").every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)) && /[a-z]/.test(value.split(".").at(-1));
}
const ERROR_GROUPS = [
  [400, "TASK8_DOMAIN_INPUT_INVALID", ["TASK8_DOMAIN_INPUT_INVALID", "TASK8_DOMAIN_BODY_REJECTED", "TASK8_DOMAIN_REQUEST_INVALID", "TASK8_DOMAIN_IDEMPOTENCY_REQUIRED", "22023", "22P02", "23514", "23503"]],
  [401, "TASK8_DOMAIN_SESSION_REQUIRED", ["TASK8_DOMAIN_SESSION_REQUIRED", "TASK8_SESSION_REQUIRED", "TASK8_SESSION_INVALID", "AUTH_ACCESS_TOKEN_INVALID", "AUTH_SESSION_INVALID", "AUTH_SESSION_REVOKED"]],
  [403, "TASK8_DOMAIN_PLATFORM_REQUIRED", ["TASK8_DOMAIN_PLATFORM_REQUIRED", "TASK8_PLATFORM_REQUIRED"]],
  [403, "TASK8_DOMAIN_ORIGIN_REJECTED", ["TASK8_DOMAIN_ORIGIN_REJECTED"]],
  [403, "TASK8_DOMAIN_ACTION_REJECTED", ["TASK8_GRANT_REQUIRED", "TASK8_DOMAIN_ADMISSION_REJECTED", "42501", "P0001"]],
  [409, "TASK8_DOMAIN_CONFLICT", ["23505", "40001", "40P01", "TASK8_DOMAIN_IDEMPOTENCY_CONFLICT", "TASK8_DOMAIN_CLAIM_CHANGED", "TASK8_DOMAIN_CONFIG_CHANGED", "TASK8_DOMAIN_JOB_STALE", "TASK8_DOMAIN_REVISION_LIMIT"]],
  [503, "TASK8_DOMAIN_DISABLED", ["TASK8_DOMAIN_DISABLED", "TASK8_DOMAIN_WORKFLOW_DISABLED", "TASK8_DISABLED"]]
];
const PUBLIC_ERRORS = new Map(ERROR_GROUPS.flatMap(([status, code, inputs]) => inputs.map(input => [input, { status, code }])));
function safeFailure(error) {
  let code;
  try { code = error?.code; } catch { /* A hostile getter is not public error authority. */ }
  return PUBLIC_ERRORS.get(code) || { status: 503, code: "TASK8_DOMAIN_UNAVAILABLE" };
}
function reject(res, status, code) { return res.status(status).json({ success: false, code }); }
function middleware(handler) {
  return (req, res, next) => {
    let called = false;
    const once = error => { if (!called) { called = true; next(error); } };
    try { Promise.resolve(handler(req, res, once)).catch(once); } catch (error) { once(error); }
  };
}
const guarded = handler => (req, res, next) => Promise.resolve().then(() => handler(req, res)).catch(next);
function originsFor(values) {
  check(Array.isArray(values) && values.length > 0 && values.length <= 20, "TASK8_DOMAIN_ROUTER_CONFIGURATION_INVALID");
  for (const value of values) {
    check(typeof value === "string" && value.length <= 255, "TASK8_DOMAIN_ROUTER_CONFIGURATION_INVALID");
    let parsed; try { parsed = new URL(value); } catch { throw fault("TASK8_DOMAIN_ROUTER_CONFIGURATION_INVALID"); }
    check(parsed.protocol === "https:" && !parsed.username && !parsed.password && parsed.origin === value, "TASK8_DOMAIN_ROUTER_CONFIGURATION_INVALID");
  }
  return new Set(values);
}

// This parser is backend-local: the separately deployed backend does not contain
// root workspace scripts. Duplicate/unsafe keys are refused before object creation.
function strictJson(bytes) {
  check(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= 8192, "TASK8_DOMAIN_BODY_REJECTED");
  let source; try { source = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { throw fault("TASK8_DOMAIN_BODY_REJECTED"); }
  let at = 0, nodes = 0;
  const invalid = () => { throw fault("TASK8_DOMAIN_BODY_REJECTED"); };
  const space = () => { while (at < source.length && /[\x20\t\r\n]/.test(source[at])) at++; };
  function string() {
    if (source[at] !== '"') invalid(); const start = at++;
    while (at < source.length) {
      const char = source[at++];
      if (char === '"') {
        let result; try { result = JSON.parse(source.slice(start, at)); } catch { invalid(); }
        if (/[\uD800-\uDFFF]/u.test(result)) invalid(); return result;
      }
      if (char === "\\") { if (at >= source.length) invalid(); at++; }
      else if (char.charCodeAt(0) < 32) invalid();
    }
    invalid();
  }
  function value(depth) {
    if (depth > 12 || ++nodes > 2048) invalid(); space(); const char = source[at];
    if (char === '"') return string();
    if (char === "{") {
      at++; space(); const result = Object.create(null), keys = new Set();
      if (source[at] === "}") { at++; return result; }
      while (at < source.length) {
        space(); const key = string();
        if (keys.has(key) || ["__proto__", "constructor", "prototype"].includes(key)) invalid(); keys.add(key);
        space(); if (source[at++] !== ":") invalid(); result[key] = value(depth + 1); space();
        const delimiter = source[at++]; if (delimiter === "}") return result; if (delimiter !== ",") invalid();
      }
      invalid();
    }
    if (char === "[") {
      at++; space(); const result = []; if (source[at] === "]") { at++; return result; }
      while (at < source.length) { result.push(value(depth + 1)); space(); const delimiter = source[at++]; if (delimiter === "]") return result; if (delimiter !== ",") invalid(); }
      invalid();
    }
    for (const [text, result] of [["true", true], ["false", false], ["null", null]]) if (source.startsWith(text, at)) { at += text.length; return result; }
    const match = source.slice(at).match(/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/);
    if (!match || match[0].length > 64) invalid(); at += match[0].length; const number = Number(match[0]);
    if (!Number.isFinite(number) || Number.isInteger(number) && !Number.isSafeInteger(number)) invalid(); return number;
  }
  const parsed = value(0); space(); if (at !== source.length || !object(parsed)) invalid(); return parsed;
}
function requestInput(input) {
  exact(input, ["payload", "idempotencyKey"]); exact(input.payload, ["tenantId", "domainId", "reason"]);
  check(uuid(input.payload.tenantId) && uuid(input.payload.domainId) && typeof input.payload.reason === "string"
    && input.payload.reason.trim().length >= 8 && input.payload.reason.length <= 500
    && typeof input.idempotencyKey === "string" && /^[A-Za-z0-9._:-]{8,120}$/.test(input.idempotencyKey));
  return { payload: { tenantId: input.payload.tenantId.toLowerCase(), domainId: input.payload.domainId.toLowerCase(), reason: input.payload.reason }, idempotencyKey: input.idempotencyKey };
}
function snapshot(record, keys) {
  check(object(record), "TASK8_DOMAIN_STORE_RESULT_INVALID");
  return Object.fromEntries(keys.map(key => [key, record[key]]));
}
function requestResult(record) {
  const v = snapshot(record, ["jobId", "state", "revision", "dnsName", "dnsChallenge", "expiresAt", "duplicate", "mode", "publicActivationApproved"]);
  check(uuid(v.jobId) && STATES.includes(v.state) && Number.isSafeInteger(v.revision) && v.revision > 0
    && typeof v.dnsName === "string" && v.dnsName.length <= 253 && v.dnsName.startsWith("_saas-verify.") && hostname(v.dnsName.slice(13))
    && typeof v.dnsChallenge === "string" && /^saas-verify-[a-f0-9-]{36}$/.test(v.dnsChallenge) && uuid(v.dnsChallenge.slice(12))
    && timestamp(v.expiresAt) && typeof v.duplicate === "boolean" && v.mode === "test" && v.publicActivationApproved === false,
  "TASK8_DOMAIN_STORE_RESULT_INVALID");
  return v;
}
function readResult(record, domainId) {
  const v = snapshot(record, ["domainId", "jobId", "state", "revision", "hostname", ...FLAGS, "propertyRoutingVerified", "publicActivationApproved", "mode", "expiresAt", "observedAt", "validUntil", "reasonCode"]);
  const hasJob = uuid(v.jobId), positive = FLAGS.some(key => v[key] === true), verified = FLAGS.every(key => v[key] === true);
  check(v.domainId === domainId && [...STATES, "not_requested"].includes(v.state) && hostname(v.hostname)
    && Number.isSafeInteger(v.revision) && v.revision >= 0 && FLAGS.every(key => typeof v[key] === "boolean")
    && FLAGS.slice(1).every((key, index) => !v[key] || v[FLAGS[index]])
    && v.propertyRoutingVerified === false && v.publicActivationApproved === false && v.mode === "test"
    && (v.state === "not_requested" ? !hasJob && v.jobId == null && v.revision === 0
      && ["expiresAt", "observedAt", "validUntil", "reasonCode"].every(key => v[key] == null) : hasJob && v.revision > 0)
    && ["expiresAt", "observedAt", "validUntil"].every(key => v[key] == null || timestamp(v[key]))
    && (!hasJob || timestamp(v.expiresAt))
    && (v.observedAt == null && v.validUntil == null || timestamp(v.observedAt) && timestamp(v.validUntil)
      && Date.parse(v.observedAt) < Date.parse(v.validUntil) && Date.parse(v.validUntil) <= Date.parse(v.observedAt) + 300000
      && timestamp(v.expiresAt) && Date.parse(v.validUntil) <= Date.parse(v.expiresAt))
    && (!positive || hasJob && timestamp(v.observedAt) && ["verified", "held", "failed"].includes(v.state))
    && (v.state === "verified") === verified
    && (v.reasonCode == null || typeof v.reasonCode === "string" && /^TASK8_DOMAIN_[A-Z_]{1,100}$/.test(v.reasonCode)),
  "TASK8_DOMAIN_STORE_RESULT_INVALID");
  return { domainId, jobId: hasJob ? v.jobId : null, state: v.state, revision: v.revision, hostname: v.hostname,
    ...Object.fromEntries(FLAGS.map(key => [key, v[key]])), propertyRoutingVerified: false, publicActivationApproved: false, mode: "test",
    expiresAt: v.expiresAt ?? null, observedAt: v.observedAt ?? null, validUntil: v.validUntil ?? null,
    ...(v.reasonCode == null ? {} : { reasonCode: v.reasonCode }) };
}

function createDomainVerificationAdminRouter({ enabled = false, workflow, requirePlatformSession, allowedOrigins, admitAdmin } = {}) {
  const router = express.Router({ caseSensitive: true, strict: true });
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store"); res.set("X-Content-Type-Options", "nosniff");
    if (enabled !== true) return reject(res, 503, "TASK8_DOMAIN_DISABLED"); return next();
  });
  if (enabled === true) {
    check(workflow && ["request", "read"].every(key => typeof workflow[key] === "function")
      && typeof requirePlatformSession === "function" && typeof admitAdmin === "function", "TASK8_DOMAIN_ROUTER_CONFIGURATION_INVALID");
    const origins = originsFor(allowedOrigins);
    router.use(middleware(admitAdmin));
    router.use((req, _res, next) => {
      if (typeof req.url !== "string" || req.url.length > 2048) return next(fault("TASK8_DOMAIN_INPUT_INVALID"));
      const origin = req.headers.origin;
      if (req.method === "POST" && typeof origin !== "string" || origin !== undefined && (typeof origin !== "string" || !origins.has(origin))) return next(fault("TASK8_DOMAIN_ORIGIN_REJECTED"));
      return next();
    });
    router.use(middleware(requirePlatformSession));
    router.use((req, _res, next) => {
      if (req.authPrincipal?.principal_type !== "platform_admin") return next(fault(req.authPrincipal ? "TASK8_DOMAIN_PLATFORM_REQUIRED" : "TASK8_DOMAIN_SESSION_REQUIRED"));
      if (!uuid(req.authSession?.session_id) || !sessionVersion(req.authSession?.version)) return next(fault("TASK8_DOMAIN_SESSION_REQUIRED")); return next();
    });
    const raw = express.raw({ type: () => true, limit: 8192, inflate: false });
    router.post("/requests", (req, _res, next) => {
      const type = req.headers["content-type"], encoding = req.headers["content-encoding"];
      if (req.url.includes("?") || typeof type !== "string" || type.length > 100
        || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(type)
        || encoding !== undefined && (typeof encoding !== "string" || encoding.trim().toLowerCase() !== "identity") || req.body !== undefined) return next(fault("TASK8_DOMAIN_BODY_REJECTED")); return next();
    }, (req, res, next) => raw(req, res, error => next(error ? fault("TASK8_DOMAIN_BODY_REJECTED") : undefined)), guarded(async (req, res) => {
      const input = requestInput(strictJson(req.body));
      return res.json({ success: true, data: requestResult(await workflow.request(req, input)) });
    }));
    router.get("/status", guarded(async (req, res) => {
      if (req.method !== "GET") return reject(res, 404, "TASK8_DOMAIN_ROUTE_NOT_FOUND");
      check(req.body === undefined && req.headers["transfer-encoding"] === undefined
        && (req.headers["content-length"] === undefined || req.headers["content-length"] === "0"));
      const query = new URLSearchParams(req.url.includes("?") ? req.url.slice(req.url.indexOf("?") + 1) : "");
      check([...query.keys()].length === 2 && ["tenantId", "domainId"].every(key => query.getAll(key).length === 1 && uuid(query.get(key))));
      const input = { tenantId: query.get("tenantId").toLowerCase(), domainId: query.get("domainId").toLowerCase() };
      return res.json({ success: true, data: readResult(await workflow.read(req, input), input.domainId) });
    }));
  }
  router.use((_req, res) => reject(res, 404, "TASK8_DOMAIN_ROUTE_NOT_FOUND"));
  router.use((error, _req, res, _next) => { const failure = safeFailure(error); return reject(res, failure.status, failure.code); });
  return router;
}

module.exports = { createDomainVerificationAdminRouter, strictAdminJson: strictJson };
