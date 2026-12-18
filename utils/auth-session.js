"use strict";

const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { env } = require("../config/env");
const { withAuthTransaction, readAuthLookup } = require("./tenant-database");
const { getConfiguredTenantAliasOrigins } = require("./public-hotel-access");

const ACCESS_TOKEN_VERSION = 2;
const ACCESS_TOKEN_ALGORITHM = "HS256";
const MAX_ACCESS_TTL_SECONDS = 1200;
const PRINCIPAL_PLATFORM_ADMIN = "platform_admin";
const PRINCIPAL_HOTEL_STAFF = "hotel_staff";
const REFRESH_INTENT_HEADER = "x-auth-intent";
const REFRESH_INTENT_VALUE = "session-refresh";
const LOGOUT_INTENT_VALUE = "session-logout";

function securityError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function positiveInteger(value, name, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw securityError("AUTH_CONFIG_INVALID", `${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function assertSessionConfig() {
  if (!env.tenantRuntimeEnabled || !String(env.tenantDatabaseUrl || "").trim()) {
    throw securityError(
      "AUTH_SESSION_DATABASE_UNAVAILABLE",
      "Session security requires the restricted tenant database runtime"
    );
  }
  if (String(env.accessTokenSecret || "").length < 32) {
    throw securityError("AUTH_ACCESS_SECRET_INVALID", "ACCESS_TOKEN_SECRET must contain at least 32 characters");
  }
  if (String(env.refreshTokenHmacSecret || "").length < 32) {
    throw securityError(
      "AUTH_REFRESH_SECRET_INVALID",
      "REFRESH_TOKEN_HMAC_SECRET must contain at least 32 characters"
    );
  }
  positiveInteger(env.authAccessTokenTtlSeconds, "AUTH_ACCESS_TOKEN_TTL_SECONDS", {
    min: 60,
    max: MAX_ACCESS_TTL_SECONDS
  });
  positiveInteger(env.authRefreshTokenTtlSeconds, "AUTH_REFRESH_TOKEN_TTL_SECONDS", {
    min: 300,
    max: 691200
  });
  if (!String(env.authTokenIssuer || "").trim() || !String(env.authTokenAudience || "").trim()) {
    throw securityError("AUTH_TOKEN_IDENTITY_INVALID", "Token issuer and audience are required");
  }
}

function normalizePrincipalType(value) {
  const principalType = String(value || "").trim().toLowerCase();
  if (![PRINCIPAL_PLATFORM_ADMIN, PRINCIPAL_HOTEL_STAFF].includes(principalType)) {
    throw securityError("AUTH_PRINCIPAL_TYPE_INVALID", "Unsupported authentication principal type");
  }
  return principalType;
}

function normalizePrincipalId(value) {
  const id = String(value || "").trim();
  if (!/^[1-9][0-9]*$/.test(id)) {
    throw securityError("AUTH_PRINCIPAL_ID_INVALID", "Authentication principal ID is invalid");
  }
  return id;
}

function createRefreshCredential(sessionId, principalType, principalId) {
  const type = normalizePrincipalType(principalType);
  const id = normalizePrincipalId(principalId);
  if (!/^[0-9a-f-]{36}$/i.test(String(sessionId || ""))) {
    throw securityError("AUTH_SESSION_ID_INVALID", "Session ID is invalid");
  }
  return ["r1", sessionId, type, id, crypto.randomBytes(32).toString("base64url")].join(".");
}

function parseRefreshCredential(value) {
  const parts = String(value || "").split(".");
  if (parts.length !== 5 || parts[0] !== "r1" || !/^[0-9a-f-]{36}$/i.test(parts[1])) {
    throw securityError("AUTH_REFRESH_INVALID", "Refresh credential is invalid");
  }
  if (!/^[A-Za-z0-9_-]{43}$/.test(parts[4])) {
    throw securityError("AUTH_REFRESH_INVALID", "Refresh credential is invalid");
  }
  return Object.freeze({
    sessionId: parts[1].toLowerCase(),
    principalType: normalizePrincipalType(parts[2]),
    principalId: normalizePrincipalId(parts[3]),
    credential: parts.join(".")
  });
}

function hashRefreshCredential(value) {
  assertSessionConfig();
  return crypto
    .createHmac("sha256", env.refreshTokenHmacSecret)
    .update(String(value || ""), "utf8")
    .digest();
}

function hashUserAgent(value) {
  const normalized = String(value || "").trim();
  return normalized ? crypto.createHash("sha256").update(normalized).digest() : null;
}

function accessExpiryDate(now = Date.now()) {
  assertSessionConfig();
  return new Date(now + env.authAccessTokenTtlSeconds * 1000);
}

function refreshExpiryDate(now = Date.now()) {
  assertSessionConfig();
  return new Date(now + env.authRefreshTokenTtlSeconds * 1000);
}

function buildAccessClaims(principal, sessionId) {
  const principalType = normalizePrincipalType(principal?.principal_type);
  const claims = {
    sub: normalizePrincipalId(principal?.principal_id),
    sid: String(sessionId || "").toLowerCase(),
    ver: ACCESS_TOKEN_VERSION,
    typ: "access",
    principal_type: principalType
  };
  if (principalType === PRINCIPAL_HOTEL_STAFF) {
    claims.tenant_id = String(principal?.tenant_id || "").toLowerCase();
    claims.property_id = normalizePrincipalId(principal?.property_id);
  }
  return claims;
}

function signAccessToken(principal, sessionId) {
  assertSessionConfig();
  return jwt.sign(buildAccessClaims(principal, sessionId), env.accessTokenSecret, {
    algorithm: ACCESS_TOKEN_ALGORITHM,
    expiresIn: env.authAccessTokenTtlSeconds,
    issuer: env.authTokenIssuer,
    audience: env.authTokenAudience,
    jwtid: crypto.randomUUID()
  });
}

function verifyAccessToken(token) {
  assertSessionConfig();
  const decoded = jwt.verify(token, env.accessTokenSecret, {
    algorithms: [ACCESS_TOKEN_ALGORITHM],
    issuer: env.authTokenIssuer,
    audience: env.authTokenAudience
  });
  return checkAccessClaims(decoded);
}

function checkAccessClaims(decoded) {
  if (
    decoded?.ver !== ACCESS_TOKEN_VERSION ||
    decoded?.typ !== "access" ||
    !decoded?.sid ||
    !decoded?.sub
  ) {
    throw securityError("AUTH_ACCESS_TOKEN_INVALID", "Access token claims are invalid");
  }
  for (const forbiddenClaim of ["role", "kdsRole", "kds_role", "hotelSlug", "hotel_slug", "permissions"]) {
    if (Object.prototype.hasOwnProperty.call(decoded, forbiddenClaim)) {
      throw securityError(
        "AUTH_ACCESS_TOKEN_FORBIDDEN_CLAIM",
        "Access token contains a server-authoritative claim"
      );
    }
  }
  decoded.principal_type = normalizePrincipalType(decoded.principal_type);
  decoded.sub = normalizePrincipalId(decoded.sub);
  return decoded;
}

// A client can surrender a previously issued session without renewing it.
// Never pass this reference to an access guard or mint tokens from it.
// Authentication on all protected routes still uses verifyAccessToken.
function staffSessionReference(token) {
  assertSessionConfig();
  const claims = checkAccessClaims(jwt.verify(token, env.accessTokenSecret, {
    algorithms: [ACCESS_TOKEN_ALGORITHM],
    issuer: env.authTokenIssuer,
    audience: env.authTokenAudience,
    ignoreExpiration: true,
    maxAge: env.authRefreshTokenTtlSeconds
  }));
  if (claims.principal_type !== PRINCIPAL_HOTEL_STAFF ||
      !Number.isSafeInteger(claims.iat) || claims.iat > Math.floor(Date.now() / 1000) ||
      !Number.isSafeInteger(claims.exp) || claims.exp <= claims.iat || claims.exp - claims.iat > MAX_ACCESS_TTL_SECONDS ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(claims.sid)) {
    throw securityError("AUTH_ACCESS_TOKEN_INVALID", "Invalid staff session reference");
  }
  return claims;
}

function matchesStaffCookie(claims, credential) {
  if (!credential) return false;
  try {
    const parsed = parseRefreshCredential(credential);
    return parsed.sessionId === claims.sid && parsed.principalId === claims.sub &&
      parsed.principalType === PRINCIPAL_HOTEL_STAFF;
  } catch {
    return false;
  }
}

function isStaffRefreshBound(token, credential) {
  return matchesStaffCookie(staffSessionReference(token), credential);
}

async function surrenderStaffSession(token, credential, requestId) {
  const claims = staffSessionReference(token);
  // The signed bearer selects exactly one row. A shared cookie never selects
  // a session to revoke, including when a different tab has just signed in.
  try {
    const principal = await validateSession(claims);
    assertAccessPrincipalBinding(claims, principal);
    if (await revokeSession(claims, "logout", requestId) !== true) {
      throw securityError("AUTH_SESSION_INVALID", "Session could not be closed");
    }
  } catch (error) {
    // A retry after a lost response must not create another logout event.
    if (error.code !== "AUTH_SESSION_REVOKED") throw error;
  }
  return { clearCookie: matchesStaffCookie(claims, credential) };
}

function assertAccessPrincipalBinding(decoded, principal) {
  if (
    normalizePrincipalType(decoded?.principal_type) !== normalizePrincipalType(principal?.principal_type) ||
    normalizePrincipalId(decoded?.sub) !== normalizePrincipalId(principal?.principal_id) ||
    String(decoded?.sid || "").toLowerCase() !== String(principal?.session_id || "").toLowerCase()
  ) {
    throw securityError("AUTH_PRINCIPAL_BINDING_MISMATCH", "Access token principal binding is invalid");
  }
  if (decoded.principal_type === PRINCIPAL_HOTEL_STAFF && (
    String(decoded.tenant_id || "").toLowerCase() !== String(principal.tenant_id || "").toLowerCase() ||
    String(decoded.property_id || "") !== String(principal.property_id || "")
  )) {
    throw securityError(
      "AUTH_TENANT_CLAIM_MISMATCH",
      "Access-token tenant context does not match the active principal"
    );
  }
  return true;
}

function isVersionTwoAccessToken(token) {
  const decoded = jwt.decode(String(token || ""));
  return decoded?.ver === ACCESS_TOKEN_VERSION || decoded?.typ === "access" || !!decoded?.sid;
}

async function queryJsonFunction(sql, params = [], { readOnly = false, transaction = withAuthTransaction } = {}) {
  return transaction(async (client) => {
    const result = await client.query(sql, params);
    return result.rows?.[0]?.result ?? null;
  }, { readOnly });
}

async function getAdminLoginPrincipal(email, { transaction = withAuthTransaction } = {}) {
  return queryJsonFunction(
    "SELECT public.task4_get_admin_login_principal($1) AS result",
    [String(email || "").trim().toLowerCase()],
    { readOnly: true, transaction }
  );
}

async function getStaffLoginCandidates(hotelSlug) {
  const slug = String(hotelSlug || "").trim().toLowerCase();
  const result = /^[a-z0-9-]{1,120}$/.test(slug) && env.tenantRuntimeEnabled
    ? await readAuthLookup({kind:"staff-candidates", slug})
    : await queryJsonFunction(
    "SELECT public.task4_get_staff_login_candidates($1) AS result",
    [slug],
    { readOnly: true }
  );
  return Array.isArray(result) ? result : [];
}

async function recordSecurityEvent({
  eventType,
  outcome,
  principalType = null,
  principalId = null,
  sessionId = null,
  tenantId = null,
  propertyId = null,
  requestId = null,
  safeContext = {}
}) {
  return queryJsonFunction(
    `SELECT public.task4_record_auth_security_event(
      $1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb
    ) AS result`,
    [
      eventType, outcome, principalType, principalId, sessionId,
      tenantId, propertyId, requestId, JSON.stringify(safeContext || {})
    ]
  );
}

async function createSession({ principalType, principalId, userAgent = "", requestId = null }, {transaction, checkStaffAccess = false, staffScope = null} = {}) {
  assertSessionConfig();
  const type = normalizePrincipalType(principalType);
  const id = normalizePrincipalId(principalId);
  const sessionId = crypto.randomUUID();
  const refreshFamilyId = crypto.randomUUID();
  const refreshCredential = createRefreshCredential(sessionId, type, id);
  const accessExpiresAt = accessExpiryDate();
  const refreshExpiresAt = refreshExpiryDate();
  if ((checkStaffAccess || staffScope) && type !== PRINCIPAL_HOTEL_STAFF) {
    throw securityError("AUTH_PRINCIPAL_TYPE_INVALID", "Staff access requires a staff session");
  }
  const scopedLogin = staffScope && transaction === undefined;
  const guard = scopedLogin ? `
    FROM pg_catalog.pg_roles WHERE rolname=current_user AND rolname='app_tenant_runtime'
      AND rolcanlogin AND NOT rolsuper AND NOT rolbypassrls
      AND current_setting('app.tenant_id',true)::uuid = $10::uuid
      AND current_setting('app.property_id',true)::bigint = $11::bigint
      AND current_setting('statement_timeout')::interval = $13::interval
      AND EXISTS (SELECT 1 FROM public.hotel_staff_access a WHERE a.id=$3 AND a.tenant_id=$10
        AND a.property_id=$11 AND a.hotel_slug=$12 AND a.pin_hash=$14 AND a.is_active FOR UPDATE)` : "";
  const create = `SELECT public.task4_create_auth_session(
    $1,$2,$3,$4,$5,$6,$7,$8,$9
  ) AS result${guard}`;
  // The mandatory decision uses only the newly issued session. Both
  // functions run on the same restricted transaction, with bound values.
  const decision = checkStaffAccess ? `, CASE WHEN result->>'status'='created' THEN
      saas_control.can_use((result->>'session_id')::uuid,(result->>'version')::bigint,
        (result->>'tenant_id')::uuid,(result->>'property_id')::bigint,
        'continuity'::text,'read'::text) END AS decision` : "";
  const params = [
    sessionId, type, id, refreshFamilyId,
    hashRefreshCredential(refreshCredential), accessExpiresAt,
    refreshExpiresAt, hashUserAgent(userAgent), requestId
  ];
  let sql = checkStaffAccess
    ? `WITH issued AS MATERIALIZED (${create}) SELECT result${decision} FROM issued` : create;
  if (staffScope) {
    // On a scoped staff connection, read features and record last login
    // only if the freshly resolved identity still matches the PIN candidate.
    params.push(staffScope.tenantId, staffScope.propertyId, staffScope.propertySlug);
    sql = `WITH issued AS MATERIALIZED (${create}), verified AS MATERIALIZED (
      SELECT result FROM issued WHERE result->>'status'='created'
        AND result->>'principal_type'='hotel_staff' AND (result->>'principal_id')::bigint=$3
        AND (result->>'tenant_id')::uuid=$10::uuid AND (result->>'property_id')::bigint=$11::bigint
        AND result->>'hotel_slug'=$12::text
    ), recorded AS (
      UPDATE public.hotel_staff_access a SET last_login_at=clock_timestamp()
      FROM verified WHERE a.id=$3 AND a.tenant_id=$10 AND a.property_id=$11
        AND a.hotel_slug=$12 AND a.is_active=true RETURNING a.id
    )
    SELECT result${decision}, (
      SELECT to_jsonb(f) FROM public.hotel_feature_settings f
      WHERE f.tenant_id=$10 AND f.property_id=$11 AND f.hotel_slug=$12
    ) AS features FROM verified JOIN recorded ON recorded.id=$3`;
  }
  const row = scopedLogin
    ? (await require("./tenant-database").runScopedLogin(staffScope,sql,params)).rows[0]
    : await (transaction || withAuthTransaction)(async client => (await client.query(sql, params)).rows?.[0],
      {readOnly:false});
  const principal = row?.result;
  if (principal?.status !== "created") {
    throw securityError("AUTH_SESSION_CREATE_FAILED", "Authentication session could not be created");
  }
  return {
    accessToken: signAccessToken(principal, sessionId),
    refreshCredential,
    accessExpiresAt,
    refreshExpiresAt,
    ...(checkStaffAccess ? {loginDecision:row.decision} : {}),
    ...(staffScope ? {featureRow:row.features} : {}),
    principal
  };
}

async function validateSession(decoded, { transaction = withAuthTransaction, workspace = false } = {}) {
  const result = workspace && env.tenantRuntimeEnabled && decoded.principal_type === PRINCIPAL_PLATFORM_ADMIN &&
      transaction === withAuthTransaction && typeof decoded.sub === "string" && /^[1-9][0-9]{0,18}$/.test(decoded.sub)
    ? await readAuthLookup({kind:"admin-session",sid:decoded.sid,sub:decoded.sub,principal_type:decoded.principal_type})
    : await queryJsonFunction(
    "SELECT public.task4_validate_auth_session($1,$2,$3) AS result",
    [decoded.sid, decoded.principal_type, decoded.sub],
    { transaction }
  );
  if (result?.status !== "active") {
    throw securityError(
      result?.status === "revoked" ? "AUTH_SESSION_REVOKED" : "AUTH_SESSION_INVALID",
      "Authentication session is not active"
    );
  }
  return result;
}

async function rotateRefreshCredential(value, requestId = null) {
  assertSessionConfig();
  const parsed = parseRefreshCredential(value);
  const nextCredential = createRefreshCredential(
    parsed.sessionId,
    parsed.principalType,
    parsed.principalId
  );
  const accessExpiresAt = accessExpiryDate();
  const principal = await queryJsonFunction(
    `SELECT public.task4_rotate_auth_refresh(
      $1,$2,$3,$4,$5,$6,$7
    ) AS result`,
    [
      parsed.sessionId, parsed.principalType, parsed.principalId,
      hashRefreshCredential(parsed.credential), hashRefreshCredential(nextCredential),
      accessExpiresAt, requestId
    ]
  );
  if (principal?.status !== "rotated") {
    throw securityError(
      principal?.status === "refresh_replay" ? "AUTH_REFRESH_REPLAY" : "AUTH_REFRESH_REJECTED",
      "Refresh credential was rejected"
    );
  }
  return {
    accessToken: signAccessToken(principal, parsed.sessionId),
    refreshCredential: nextCredential,
    accessExpiresAt,
    principal
  };
}

async function revokeSession(decoded, reason = "logout", requestId = null) {
  if (process.env.SERVEHOTELS_CONNECTED_LOCAL === "true") {
    const local = require("../saas/private-owner");
    if (local.isSession(decoded.sid)) {
      local.logout(decoded.sid);
      return {status:"revoked"};
    }
  }
  return queryJsonFunction(
    "SELECT public.task4_revoke_auth_session($1,$2,$3,$4,$5) AS result",
    [decoded.sid, decoded.principal_type, decoded.sub, reason, requestId]
  );
}

function refreshCookieName(principalType) {
  const suffix = normalizePrincipalType(principalType) === PRINCIPAL_PLATFORM_ADMIN
    ? "admin_refresh"
    : "staff_refresh";
  return env.authRefreshCookieSecure ? `__Secure-atithi_${suffix}` : `atithi_${suffix}`;
}

function refreshCookiePath(principalType) {
  return normalizePrincipalType(principalType) === PRINCIPAL_PLATFORM_ADMIN
    ? "/api/auth"
    : "/api/staff";
}

function refreshCookieOptions(principalType) {
  return {
    httpOnly: true,
    secure: env.authRefreshCookieSecure,
    sameSite: env.authRefreshCookieSameSite,
    path: refreshCookiePath(principalType),
    maxAge: env.authRefreshTokenTtlSeconds * 1000
  };
}

function parseCookies(req) {
  return String(req?.headers?.cookie || "")
    .split(";")
    .reduce((result, part) => {
      const index = part.indexOf("=");
      if (index <= 0) return result;
      const key = part.slice(0, index).trim();
      try {
        result[key] = decodeURIComponent(part.slice(index + 1).trim());
      } catch {
        result[key] = "";
      }
      return result;
    }, {});
}

function getRefreshCookie(req, principalType) {
  return parseCookies(req)[refreshCookieName(principalType)] || "";
}

function setRefreshCookie(res, principalType, credential) {
  res.cookie(refreshCookieName(principalType), credential, refreshCookieOptions(principalType));
}

function clearRefreshCookie(res, principalType) {
  const { maxAge, ...options } = refreshCookieOptions(principalType);
  res.clearCookie(refreshCookieName(principalType), options);
}

function normalizedOrigin(value) {
  return String(value || "").trim().replace(/\/$/, "");
}

function allowedMutationOrigins() {
  return [
    env.frontendUrl,
    env.adminUrl,
    ...String(env.frontendOrigins || "").split(","),
    ...getConfiguredTenantAliasOrigins()
  ].map(normalizedOrigin).filter(Boolean);
}

function requireAuthMutationIntent(req, expectedIntent) {
  const intent = String(req?.headers?.[REFRESH_INTENT_HEADER] || "").trim();
  const origin = normalizedOrigin(req?.headers?.origin);
  if (intent !== expectedIntent || !origin || !allowedMutationOrigins().includes(origin)) {
    throw securityError("AUTH_MUTATION_ORIGIN_REJECTED", "Authentication request origin was rejected");
  }
}

module.exports = {
  ACCESS_TOKEN_VERSION,
  LOGOUT_INTENT_VALUE,
  PRINCIPAL_HOTEL_STAFF,
  PRINCIPAL_PLATFORM_ADMIN,
  REFRESH_INTENT_VALUE,
  assertSessionConfig,
  assertAccessPrincipalBinding,
  buildAccessClaims,
  clearRefreshCookie,
  createRefreshCredential,
  createSession,
  getAdminLoginPrincipal,
  getRefreshCookie,
  getStaffLoginCandidates,
  hashRefreshCredential,
  isStaffRefreshBound,
  isVersionTwoAccessToken,
  parseRefreshCredential,
  recordSecurityEvent,
  requireAuthMutationIntent,
  revokeSession,
  rotateRefreshCredential,
  setRefreshCookie,
  signAccessToken,
  surrenderStaffSession,
  validateSession,
  verifyAccessToken
};
