"use strict";

// Explicit existing-session service only. Importing this adapter loads no
// environment, credentials, authentication implementation, pool or application.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BEARER = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/;
const MAX_BIGINT = 9223372036854775807n;
const METHODS = ["verifyAccessToken", "validateSession", "assertAccessPrincipalBinding", "getAdminLoginPrincipal"];
const AUTH_CODES = new Set(["AUTH_ACCESS_TOKEN_INVALID", "AUTH_ACCESS_TOKEN_FORBIDDEN_CLAIM", "AUTH_PRINCIPAL_BINDING_MISMATCH",
  "AUTH_TENANT_CLAIM_MISMATCH", "AUTH_SESSION_REVOKED", "AUTH_SESSION_INVALID", "AUTH_PRINCIPAL_TYPE_INVALID",
  "AUTH_PRINCIPAL_ID_INVALID", "TASK8_SESSION_REQUIRED"]);
const AUTH_NAMES = new Set(["TokenExpiredError", "JsonWebTokenError", "NotBeforeError"]);
const PUBLIC = Object.freeze({
  TASK8_SESSION_REQUIRED: 401, TASK8_PLATFORM_REQUIRED: 403, TASK8_REAUTHENTICATION_FAILED: 401,
  TASK8_PLATFORM_BOUNDARY_DISABLED: 503, TASK8_PLATFORM_BOUNDARY_UNAVAILABLE: 503
});
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const fault = code => Object.assign(new Error(code), { code, status: PUBLIC[code] || 503 });
function requireValue(value, code = "TASK8_SESSION_REQUIRED") { if (!value) throw fault(code); }
function positiveId(value) {
  requireValue(typeof value === "string" || typeof value === "number" && Number.isSafeInteger(value));
  const text = String(value);
  requireValue(/^[1-9][0-9]{0,18}$/.test(text) && BigInt(text) <= MAX_BIGINT);
  return text;
}
function uuid(value) { requireValue(typeof value === "string" && UUID.test(value)); return value.toLowerCase(); }
function email(value) {
  requireValue(typeof value === "string" && value.length >= 3 && value.length <= 320 && !/[\x00-\x20\x7f]/.test(value));
  return value;
}
function sanitized(error) {
  let code, name;
  try { code = error?.code; name = error?.name; } catch { return fault("TASK8_PLATFORM_BOUNDARY_UNAVAILABLE"); }
  if (typeof code === "string" && Object.hasOwn(PUBLIC, code)) return fault(code);
  if (AUTH_CODES.has(code) || AUTH_NAMES.has(name)) return fault("TASK8_SESSION_REQUIRED");
  return fault("TASK8_PLATFORM_BOUNDARY_UNAVAILABLE");
}
function sameIdentity(left, right) {
  return left.principal.principal_type === right.principal.principal_type
    && left.principal.principal_id === right.principal.principal_id
    && left.principal.email === right.principal.email
    && left.session.session_id === right.session.session_id
    && left.session.version === right.session.version;
}

function createPlatformAdminBoundary({ enabled = false, sessions, compare } = {}) {
  const admitted = new WeakMap();
  let service;
  if (enabled === true) {
    try {
      requireValue(object(sessions) && METHODS.every(method => typeof sessions[method] === "function") && typeof compare === "function",
        "TASK8_PLATFORM_BOUNDARY_CONFIGURATION_INVALID");
      // Snapshot injected functions without importing or constructing their implementation.
      service = Object.freeze(Object.fromEntries(METHODS.map(method => [method, sessions[method].bind(sessions)])));
    } catch { throw fault("TASK8_PLATFORM_BOUNDARY_CONFIGURATION_INVALID"); }
  }
  async function authenticate(req) {
    requireValue(object(req));
    const header = req.headers?.authorization;
    requireValue(typeof header === "string" && header.length <= 4103);
    if (req.rawHeaders !== undefined) {
      requireValue(Array.isArray(req.rawHeaders) && req.rawHeaders.length <= 512 && req.rawHeaders.length % 2 === 0);
      let supplied = 0;
      for (let index = 0; index < req.rawHeaders.length; index += 2) {
        requireValue(typeof req.rawHeaders[index] === "string" && typeof req.rawHeaders[index + 1] === "string");
        if (req.rawHeaders[index].toLowerCase() === "authorization") {
          supplied++; requireValue(req.rawHeaders[index + 1] === header);
        }
      }
      requireValue(supplied === 1);
    }
    const match = BEARER.exec(header);
    requireValue(match && match[1].length <= 4096);
    const decoded = await service.verifyAccessToken(match[1]);
    requireValue(object(decoded) && decoded.ver === 2 && decoded.typ === "access");
    requireValue(decoded.principal_type === "platform_admin", "TASK8_PLATFORM_REQUIRED");
    const claimedId = positiveId(decoded.sub), claimedSession = uuid(decoded.sid);
    const principal = await service.validateSession(decoded);
    requireValue(object(principal) && principal.status === "active" && principal.principal_type === "platform_admin");
    requireValue(positiveId(principal.principal_id) === claimedId && uuid(principal.session_id) === claimedSession);
    requireValue(await service.assertAccessPrincipalBinding(decoded, principal) === true);
    const version = positiveId(principal.version), address = email(principal.email);
    const identity = Object.freeze({ principal_type: "platform_admin", principal_id: claimedId,
      session_id: claimedSession, version, status: "active", email: address,
      ...(typeof principal.full_name === "string" && principal.full_name.length <= 1000 ? { full_name: principal.full_name } : {}) });
    return Object.freeze({ principal: identity, session: Object.freeze({ session_id: claimedSession, version }) });
  }
  async function requirePlatformSession(req, res, next) {
    res.set("Cache-Control", "no-store"); res.set("X-Content-Type-Options", "nosniff");
    let failure;
    try {
      requireValue(object(req));
      admitted.delete(req);
      delete req.authPrincipal; delete req.authSession;
      requireValue(enabled === true, "TASK8_PLATFORM_BOUNDARY_DISABLED");
      const current = await authenticate(req);
      req.authPrincipal = current.principal; req.authSession = current.session;
      admitted.set(req, current);
    } catch (error) { failure = sanitized(error); }
    if (failure) return res.status(failure.status).json({ success: false, code: failure.code });
    return next();
  }
  async function reauthenticate(req, password) {
    try {
      requireValue(enabled === true, "TASK8_PLATFORM_BOUNDARY_DISABLED");
      requireValue(object(req));
      const expected = admitted.get(req);
      requireValue(expected && req.authPrincipal === expected.principal && req.authSession === expected.session);
      requireValue(typeof password === "string" && password.length >= 8 && password.length <= 256, "TASK8_REAUTHENTICATION_FAILED");
      const fresh = await authenticate(req);
      requireValue(sameIdentity(expected, fresh));
      const candidate = await service.getAdminLoginPrincipal(fresh.principal.email);
      requireValue(object(candidate) && positiveId(candidate.principal_id) === fresh.principal.principal_id
        && typeof candidate.password_hash === "string" && candidate.password_hash.length > 0 && candidate.password_hash.length <= 2048,
      "TASK8_REAUTHENTICATION_FAILED");
      requireValue(await compare(password, candidate.password_hash) === true, "TASK8_REAUTHENTICATION_FAILED");
      // Honor expiry, revocation, identity and version changes during password verification.
      requireValue(req.authPrincipal === expected.principal && req.authSession === expected.session);
      requireValue(sameIdentity(expected, await authenticate(req)));
      return true;
    } catch (error) { throw sanitized(error); }
  }
  return Object.freeze({ requirePlatformSession, reauthenticate });
}

module.exports = { createPlatformAdminBoundary };
