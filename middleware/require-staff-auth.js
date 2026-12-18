"use strict";

const { hasDeskRight } = require("../utils/staff-jobs");
const { env } = require("../config/env");
const {
  verifyStaffToken,
  normalizeStaffRole,
  isStaffManagerRole,
  normalizeStaffKdsRole
} = require("../utils/auth");
const {
  PRINCIPAL_HOTEL_STAFF,
  assertAccessPrincipalBinding,
  isVersionTwoAccessToken,
  validateSession,
  verifyAccessToken
} = require("../utils/auth-session");
const { attachTenantRequestContext } = require("../utils/tenant-request-context");
const { getEffectivePermissions } = require("../utils/permissions");
const { enforceRoutePermission, resolveRoutePermission } = require("./enforce-route-permission");
const { createStaffEntitlementGuard, requirements, operationForRequest } = require("../saas/entitlements");
const enforceCommercialAccess = createStaffEntitlementGuard();
const { readSaasConfig } = require("../saas/config");
const { startStaffFoodRead } = require("./require-hotel-feature");
const { readStaffAccess } = require("../utils/tenant-database");
const { timeDatabaseCall } = require("../utils/request-timing");

// Bind the fresh SQL decision to exactly this request and policy. The
// application still checks token binding, permissions and all required modules.
async function checkCurrentAccess(req, res, decoded) {
  const permission = resolveRoutePermission(req.method, req.originalUrl || req.url);
  const [capability] = requirements(req, permission);
  const operation = operationForRequest(req);
  // Project current settings with the validated principal for table creation.
  const createOrder = req.method === "POST" && String(req.originalUrl || req.url).split("?")[0] === "/api/staff/orders";
  const project = createOrder || req.method === "GET" && /^\/api\/staff\/(?:orders(?:\/.*)?|orders-reports|orders-item-sales-reports|menu|ordering-settings|kds\/orders|tables\/floor|support-requests|room-booking\/(?:rooms|operations|bookings|advance-policy|availability)|notifications\/(?:summary|stream))$/.test(String(req.originalUrl || req.url).split("?")[0]);
  if (!project) startStaffFoodRead(req, decoded);
  const stream = typeof req.onKitchenAccess === "function" && permission === "kds.read" && req.method === "GET";
  const board = !stream && permission === "kds.read" && req.method === "GET" &&
    String(req.originalUrl || req.url).split("?")[0] === "/api/staff/kds/orders" &&
    req.query?.limit === "120" && req.query.includeServed === "false" && req.query.includeCancelled === "false" &&
    env.tenantRuntimeEnabled && env.tenantRuntimeWritesEnabled;
  const dashboard = project && require("../utils/staff-dashboard-read").dashboardRead(req,capability,env);
  const projection = dashboard || (board ? "active-kitchen" : stream ? "kitchen-event" :
    createOrder && env.tenantRuntimeEnabled && env.tenantRuntimeWritesEnabled ? "table-order" : project);
  const {principal, decision, features, order_inputs, continuity, active_tickets, dashboard_rows} =
    await timeDatabaseCall(res, () => readStaffAccess(decoded, capability, operation, projection));
  if (principal.status !== "active") {
    throw Object.assign(new Error("Inactive staff session"), {
      code: principal.status === "revoked" ? "AUTH_SESSION_REVOKED" : "AUTH_SESSION_INVALID"
    });
  }
  attachStaffCompatibilityFields(req, principal, decoded);
  if (project && features && features.hotel_slug === req.staffHotelSlug &&
      features.tenant_id === principal.tenant_id && String(features.property_id) === String(principal.property_id)) {
    const current = require("../utils/hotel-feature-settings").featureConfigFromRow(features, req.staffHotelSlug);
    if (createOrder) req.staffOrderFeatures = current;
    else req.staffReadFeatures = current;
  }
  const guard = createStaffEntitlementGuard({store:{
    canUse: (request, feature, action) =>
      request === req && feature === capability && action === operation ? decision : null
  }});
  let granted = false;
  await enforceRoutePermission(req, res, () => guard(req, res, () => { granted = true; }));
  if (granted && dashboard && req.staffReadFeatures && decision?.allowed && Array.isArray(dashboard_rows)) {
    req.dashboardRead = {[dashboard.kind]:dashboard_rows,limit:dashboard.limit,source:dashboard.source};
    if (dashboard.kind === "bookings") req.dashboardRead.withReceipts = principal.role === "owner";
  }
  if (granted && board && req.staffReadFeatures && decision?.allowed && req.staffKdsRole === "kitchen") {
    req.staffActiveTickets = active_tickets;
  }
  if (granted && stream && continuity) req.onKitchenAccess({principal, decision:continuity});
  if (granted && createOrder && req.staffOrderFeatures && decision?.allowed) req.staffTableInputs = order_inputs;
  return granted;
}

function bearerToken(req) {
  const header = String(req.headers.authorization || "");
  return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
}

function attachStaffCompatibilityFields(req, principal, decoded) {
  assertAccessPrincipalBinding(decoded, principal);
  const role = normalizeStaffRole(principal.role);
  const kdsRole = normalizeStaffKdsRole(principal.kds_role, role);
  const isManager = isStaffManagerRole(role);
  const hotelSlug = String(principal.hotel_slug || "").trim().toLowerCase();

  req.authSession = Object.freeze({
    session_id: String(principal.session_id),
    version: Number(principal.version)
  });
  req.authPrincipal = Object.freeze({ ...principal });
  req.authPermissions = getEffectivePermissions(principal);
  req.staffUser = Object.freeze({
    sub: String(principal.principal_id),
    scope: "hotel_staff",
    principalType: PRINCIPAL_HOTEL_STAFF,
    sessionId: String(principal.session_id),
    hotelSlug,
    displayName: principal.display_name || "Staff",
    role,
    isManager,
    access: require("../utils/staff-jobs").profile(principal),
    kdsRole
  });
  req.staffHotelSlug = hotelSlug;
  req.staffRole = role;
  req.staffKdsRole = kdsRole;
  req.staffCanViewManagerData = isManager;

  attachTenantRequestContext(req, {
    tenantId: principal.tenant_id,
    propertyId: principal.property_id,
    propertySlug: hotelSlug,
    source: "staff_jwt_hotel"
  });

}

async function requireStaffAuth(req, res, next) {
  try {
    const token = bearerToken(req);
    if (!token) {
      return res.status(401).json({
        success: false,
        message: "Missing or invalid authorization header"
      });
    }

    if (isVersionTwoAccessToken(token)) {
      const decoded = verifyAccessToken(token);
      if (decoded.principal_type !== PRINCIPAL_HOTEL_STAFF) {
        throw new Error("Hotel staff principal required");
      }
      if (process.env.SERVEHOTELS_CONNECTED_LOCAL === "true") {
        const local = require("../saas/private-owner");
        if (local.isSession(decoded.sid)) {
          const {principal,sub} = await local.validate(req,decoded);
          attachStaffCompatibilityFields(req,principal,decoded);
          return local.scoped(sub, () => enforceRoutePermission(req,res,() => enforceCommercialAccess(req,res,next)), decoded.sid);
        }
      }
      if (readSaasConfig().entitlementEnforcementEnabled && process.env.SERVEHOTELS_CONNECTED_LOCAL !== "true") {
        const granted = await checkCurrentAccess(req, res, decoded);
        if (granted) return require("../routes/owner-settings").guardExisting(req,res,next);
        return;
      }
      const principal = await validateSession(decoded);
      attachStaffCompatibilityFields(req, principal, decoded);
      return enforceRoutePermission(req, res, () => enforceCommercialAccess(req, res, next));
    }

    if (!env.authLegacyTokenAccepted) {
      throw new Error("Legacy access tokens are disabled");
    }
    const decoded = verifyStaffToken(token);
    const normalizedRole = normalizeStaffRole(decoded.role);
    if (normalizedRole !== "owner") throw new Error("A current staff session is required");
    const normalizedKdsRole = normalizeStaffKdsRole(decoded.kdsRole, normalizedRole);
    req.staffUser = {
      ...decoded,
      role: normalizedRole,
      isManager: isStaffManagerRole(normalizedRole),
      kdsRole: normalizedKdsRole
    };
    req.staffHotelSlug = decoded.hotelSlug;
    req.staffRole = normalizedRole;
    req.staffKdsRole = normalizedKdsRole;
    req.staffCanViewManagerData = isStaffManagerRole(normalizedRole);
    return enforceRoutePermission(req, res, () => enforceCommercialAccess(req, res, next));
  } catch (error) {
    if (res.headersSent) return;
    if (require("../utils/tenant-read-batch").isDatabaseUnavailable(error)) {
      // A temporary database failure is not evidence that the session
      // expired. Fail closed without triggering a credential refresh.
      res.set("Retry-After", "2");
      return res.status(503).json({
        success:false, code:"STAFF_ACCESS_BUSY", message:"Staff access is busy. Please try again shortly."
      });
    }
    return res.status(401).json({
      success: false,
      code: error?.code || "staff_auth_invalid",
      message: "Invalid or expired staff token"
    });
  }
}

function requireStaffManagerAccess(req, res, next) {
  if (req.staffCanViewManagerData || req.staffUser?.isManager ||
      (["roomCheckout","roomPay"].includes(req.staffTask) && hasDeskRight(req, req.staffTask)) ||
      ["bill","collect","reports","stays","reservations"].includes(req.staffTask)) {
    return next();
  }
  return res.status(403).json({
    success: false,
    code: "manager_access_required",
    message: "Manager access is required for this staff section"
  });
}

module.exports = { requireStaffAuth, requireStaffManagerAccess };
