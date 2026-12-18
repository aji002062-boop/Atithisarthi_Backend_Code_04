"use strict";

const { JsonWebTokenError } = require("jsonwebtoken");
const { env } = require("../config/env");
const {
  LOGOUT_INTENT_VALUE,
  PRINCIPAL_HOTEL_STAFF,
  REFRESH_INTENT_VALUE,
  clearRefreshCookie,
  getRefreshCookie,
  isStaffRefreshBound,
  isVersionTwoAccessToken,
  parseRefreshCredential,
  requireAuthMutationIntent,
  revokeSession,
  rotateRefreshCredential,
  setRefreshCookie,
  surrenderStaffSession
} = require("./auth-session");

function refreshHandler(expectedPrincipalType) {
  return async function handleRefresh(req, res) {
    try {
      if (!env.authRefreshEnabled) {
        return res.status(503).json({
          success: false,
          code: "auth_refresh_disabled",
          message: "Session refresh is not enabled"
        });
      }
      requireAuthMutationIntent(req, REFRESH_INTENT_VALUE);
      const currentCredential = getRefreshCookie(req, expectedPrincipalType);
      // Older clients may omit the bearer. When present, bind the refresh
      // to its signed session before touching the shared browser cookie.
      if (expectedPrincipalType === PRINCIPAL_HOTEL_STAFF && req.headers.authorization &&
          !isStaffRefreshBound(staffBearer(req), currentCredential)) {
        return res.status(401).json({ success: false, code: "AUTH_REFRESH_REJECTED", message: "Session refresh was rejected" });
      }
      const parsed = parseRefreshCredential(currentCredential);
      if (parsed.principalType !== expectedPrincipalType) {
        return res.status(401).json({ success: false, code: "AUTH_REFRESH_REJECTED", message: "Session refresh was rejected" });
      }
      const rotated = await rotateRefreshCredential(currentCredential, req.requestId || null);
      setRefreshCookie(res, expectedPrincipalType, rotated.refreshCredential);
      return res.json({
        success: true,
        token: rotated.accessToken,
        accessExpiresAt: rotated.accessExpiresAt.toISOString()
      });
    } catch (error) {
      if (expectedPrincipalType === PRINCIPAL_HOTEL_STAFF) {
        if (error.code === "AUTH_MUTATION_ORIGIN_REJECTED") {
          return res.status(403).json({ success: false, code: error.code, message: "Refresh request was rejected" });
        }
        if (!(error instanceof JsonWebTokenError) && !/^AUTH_(REFRESH_(INVALID|REPLAY|REJECTED)|ACCESS_TOKEN|PRINCIPAL)/.test(error.code || "")) {
          return res.status(503).json({ success: false, code: "AUTH_REFRESH_BUSY", message: "Please retry refresh" });
        }
        if (["AUTH_REFRESH_REPLAY", "AUTH_REFRESH_REJECTED"].includes(error.code)) {
          clearRefreshCookie(res, expectedPrincipalType);
        }
      } else {
        clearRefreshCookie(res, expectedPrincipalType);
      }
      return res.status(401).json({
        success: false,
        code: error?.code || "auth_refresh_rejected",
        message: "Session refresh was rejected"
      });
    }
  };
}

// Terminal for hosted staff sessions. Legacy tokens and the connected local
// owner retain their existing authentication middleware and scope checks.
async function staffSessionLogout(req, res, next) {
  const token = staffBearer(req);
  if (process.env.SERVEHOTELS_CONNECTED_LOCAL === "true" || !isVersionTwoAccessToken(token)) {
    return next();
  }
  try {
    requireAuthMutationIntent(req, LOGOUT_INTENT_VALUE);
    const result = await surrenderStaffSession(
      token, getRefreshCookie(req, PRINCIPAL_HOTEL_STAFF), req.requestId || null
    );
    if (result.clearCookie) clearRefreshCookie(res, PRINCIPAL_HOTEL_STAFF);
    return res.json({ success: true, message: "Logged out" });
  } catch (error) {
    if (error.code === "AUTH_MUTATION_ORIGIN_REJECTED") {
      return res.status(403).json({ success: false, code: error.code, message: "Logout request was rejected" });
    }
    if (error instanceof JsonWebTokenError ||
        /^AUTH_(ACCESS_TOKEN|SESSION_INVALID|PRINCIPAL|TENANT_CLAIM)/.test(error.code || "")) {
      return res.status(401).json({ success: false, code: "AUTH_LOGOUT_INVALID", message: "Invalid logout request" });
    }
    return res.status(503).json({ success: false, code: "AUTH_LOGOUT_BUSY", message: "Please retry logout" });
  }
}

function staffBearer(req) {
  const header = String(req.headers.authorization || "");
  return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
}

function logoutHandler(expectedPrincipalType) {
  return async function handleLogout(req, res) {
    try {
      requireAuthMutationIntent(req, LOGOUT_INTENT_VALUE);
      if (req.authPrincipal?.principal_type !== expectedPrincipalType) {
        if (req.authSession) throw new Error("Session principal mismatch");
      } else {
        await revokeSession(
          {
            sid: req.authSession.session_id,
            principal_type: req.authPrincipal.principal_type,
            sub: String(req.authPrincipal.principal_id)
          },
          "logout",
          req.requestId || null
        );
      }
      if (expectedPrincipalType !== PRINCIPAL_HOTEL_STAFF) clearRefreshCookie(res, expectedPrincipalType);
      return res.json({ success: true, message: "Logged out" });
    } catch (error) {
      if (expectedPrincipalType !== PRINCIPAL_HOTEL_STAFF) clearRefreshCookie(res, expectedPrincipalType);
      return res.status(403).json({
        success: false,
        code: error?.code || "auth_logout_rejected",
        message: "Logout request was rejected"
      });
    }
  };
}

module.exports = { logoutHandler, refreshHandler, staffSessionLogout };
