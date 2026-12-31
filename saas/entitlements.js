"use strict";

const { hasPermission } = require("../utils/permissions");
const { resolveRoutePermission } = require("../middleware/enforce-route-permission");
const { readSaasConfig } = require("./config");
const { createSaasStore } = require("./store");
const { roomOnlyEligible } = require("./room-only-checkout");
const staffPolicies = require("../utils/staff-route-permissions");

// Each exception names a reviewed existing route. An unrelated URL with a
// financial-sounding suffix must not acquire a commercial bypass.
const CONTINUITY_ROUTES = Object.freeze({
  "POST /api/staff/logout": "security",
  "POST /api/staff/payment-gateway/refund": "refund",
  "POST /api/staff/payment-gateway/reconcile": "complete",
  "POST /api/staff/owner/pin": "security",
  "POST /api/staff/owner/sessions": "security",
  "PATCH /api/staff/kds/orders/:id/kitchen-status": "complete",
  "PATCH /api/staff/kds/orders/:id/rounds/:sequence/kitchen-status": "complete",
  "PATCH /api/staff/reservations/:id/status": "complete",
  "PATCH /api/staff/inquiries/:id/status": "complete",
  "PATCH /api/staff/contact-submissions/:id/status": "complete",
  "PATCH /api/staff/support-requests/:id/status": "complete",
  "PATCH /api/staff/orders/:id/status": "complete",
  "PATCH /api/staff/orders/:id/mark-billed": "complete",
  "PATCH /api/staff/orders/:id/mark-paid": "complete",
  "PATCH /api/staff/orders/:id/mark-family-billed": "complete",
  "PATCH /api/staff/orders/:id/mark-family-paid": "complete",
  "POST /api/staff/notifications/cards/:cardKey/acknowledge": "complete",
  "PATCH /api/staff/qr-orders/:publicReference": "complete",
  "PATCH /api/staff/room-booking/bookings/:id/status": "complete",
  "POST /api/staff/room-booking/bookings/:id/combined-checkout": "complete",
  "POST /api/staff/room-booking/bookings/:id/payments": "complete",
  "POST /api/staff/room-booking/bookings/:id/refunds": "refund",
  "POST /api/staff/room-management/bookings/:id/shift": "complete",
  "POST /api/staff/room-management/bookings/:id/extend": "complete",
  "POST /api/staff/room-management/maintenance": "complete",
  "PATCH /api/staff/room-management/maintenance/:id": "complete",
  "POST /api/staff/room-management/housekeeping": "complete",
  "PATCH /api/staff/room-management/housekeeping/:id": "complete",
  "POST /api/staff/room-checkout-bill/bookings/:id/reprint": "complete",
  "POST /api/staff/room-checkout-bill/bookings/:id/audit": "complete",
  "POST /api/staff/food-order-bill/orders/:id/reprint": "complete",
  "POST /api/staff/food-order-bill/orders/:id/audit": "complete"
});
const continuityPolicies = Object.entries(CONTINUITY_ROUTES).map(([route, operation]) => {
  const source = staffPolicies.find(entry => entry.startsWith(route + " "));
  if (!source) throw new Error("Task 8 continuity policy must name an existing protected route");
  const [method, pathname] = route.split(" ");
  const expression = pathname.split("/").map(part => part.startsWith(":") ? "[^/]+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("/");
  return { method, pattern: new RegExp("^" + expression + "/?$"), operation };
});

function operationForRequest(req) {
  const method = String(req.method || "GET").toUpperCase();
  const pathname = String(req.originalUrl || req.url || "").split("?")[0];
  if (method === "GET") return "read";
  const explicit = continuityPolicies.find(policy => policy.method === method && policy.pattern.test(pathname));
  if (explicit) return explicit.operation;
  const permission = resolveRoutePermission(method, pathname);
  if (/^(?:settings|gateway|billing|payments|notifications|session)\./.test(permission)) return "configure";
  return "create";
}

function capabilityForPermission(permission) {
  if (/^(?:bookings|rooms)\./.test(permission)) return "pms";
  if (/^(?:orders|kds|tables|menu)\./.test(permission)) return "pos";
  if (/^qr\./.test(permission)) return "qr_ordering";
  if (/^reports\./.test(permission)) return "reporting";
  if (/^(?:content|inquiries)\./.test(permission)) return "website";
  // Financial, notification, settings and security obligations remain scoped by
  // RBAC and their established operational safety checks, rather than a plan.
  return "continuity";
}

async function canUse(capability, canonicalContext, { permission, operation = "create", evaluate } = {}) {
  const { principal, session, tenant, property } = canonicalContext || {};
  if (!principal || principal.principal_type !== "hotel_staff" || !session ||
      !tenant?.id || !property?.id || String(principal.tenant_id) !== String(tenant.id) ||
      String(principal.property_id) !== String(property.id) || !permission || !hasPermission(principal, permission)) {
    return { allowed: false, reason: "permission_or_scope_denied" };
  }
  if (typeof evaluate !== "function") return { allowed: false, reason: "entitlement_service_unavailable" };
  // SQL revalidates current session + ownership; callers cannot purchase access
  // by passing a capability or a frontend-computed subscription state.
  return evaluate(capability, operation);
}

// A shared permission can represent different modules (e.g. table reservations
// and room bookings). Resolve the actual protected route before consulting SQL.
function requirements(req, permission) {
  const path = String(req.originalUrl || req.url).split("?")[0].replace(/\/+$/, "");
  if (path === "/api/staff/room-service-orders") return ["pos", "pms"];
  if (path.startsWith("/api/staff/printing/")) return ["pos"];
  if (/^\/api\/staff\/(?:reservations|ordering-settings|table-master)(?:\/|$)/.test(path)) return ["pos"];
  if (/^\/api\/staff\/(?:room-management|room-booking)\//.test(path) && permission.startsWith("settings.")) return ["pms"];
  if (/^\/api\/staff\/qr-orders(?:\/|$)/.test(path) || permission.startsWith("qr.")) return ["qr_ordering", "pos"];
  if (permission === "reports.read") {
    if (path === "/api/staff/operations/books") return ["reporting"];
    if (path.endsWith("/cashier/day")) {
      const type = req.method === "GET" ? req.query?.type : req.body?.type;
      return type === "combined" ? ["reporting","pms","pos"] : ["reporting",type === "rooms" ? "pms" : "pos"];
    }
    if (path.endsWith("/reports/business")) {
      const type = String(req.query?.type || "").trim().toLowerCase();
      if (type === "combined") return ["reporting","pms","pos"];
      if (type === "rooms") return ["reporting","pms"];
      return type === "food" ? ["reporting","pos"] : ["reporting"];
    }
    return ["reporting", path.includes("/room-management/") ? "pms" : "pos"];
  }
  if (path.includes("/format")) return [path.includes("/food-order-bill/") ? "pos" : "pms"];
  return [capabilityForPermission(permission)];
}

function projectFeatures(features, decision) {
  if (!decision?.managed) return features;
  const caps = decision.capabilities;
  const active = decision.commercialActive === true;
  const { normalizeHotelFeatureConfig } = require("../utils/hotel-feature-settings");
  const result = normalizeHotelFeatureConfig({
    ...features,
    enableRoomModule: features.enableRoomModule && caps.pms === true,
    enableFoodModule: features.enableFoodModule && caps.pos === true,
    enableRoomBooking: features.enableRoomBooking && active,
    enableFoodOrdering: features.enableFoodOrdering && active,
    enableRoomReports: features.enableRoomReports && caps.reporting === true,
    enableFoodReports: features.enableFoodReports && caps.reporting === true,
    enableCombinedReports: features.enableCombinedReports && caps.reporting === true
  });
  return {...result, commercialActive: active, canUseWebsite: caps.website === true,
    canFinalizeRoomOnly: roomOnlyEligible(features, decision),
    canUseQr: caps.qr_ordering === true && result.canUseFood};
}

function validDecision(decision) {
  return decision?.allowed === true && (decision.managed === false ||
    (decision.managed === true && !!decision.capabilities && typeof decision.commercialActive === "boolean"));
}

async function issueStaffLogin(input, transaction, staffScope = null) {
  const {createSession, PRINCIPAL_HOTEL_STAFF} = require("../utils/auth-session");
  const checkStaffAccess = readSaasConfig().entitlementEnforcementEnabled;
  const session = await createSession({...input, principalType:PRINCIPAL_HOTEL_STAFF},
    {transaction, checkStaffAccess, staffScope});
  const decision = checkStaffAccess ? session.loginDecision : {allowed:true, managed:false};
  return {session, decision:validDecision(decision) ? decision : {allowed:false}};
}

function createStaffEntitlementGuard({ config = readSaasConfig, store = createSaasStore() } = {}) {
  return async function guard(req, res, next) {
    if (!config().entitlementEnforcementEnabled) return next();
    try {
      const permission = resolveRoutePermission(req.method, req.originalUrl || req.url);
      const [capability, ...alsoRequired] = requirements(req, permission);
      const operation = operationForRequest(req);
      const decision = await canUse(capability, { principal: req.authPrincipal, session: req.authSession,
        tenant: req.tenant, property: req.property }, { permission, operation,
        evaluate: (feature, operation) => {
          if (process.env.SERVEHOTELS_CONNECTED_LOCAL === "true") {
            const local = require("./private-owner");
            if (local.current(req.staffHotelSlug)) return local.decision(permission,feature,operation,req);
          }
          return store.canUse(req, feature, operation);
        } });
      if (operation === "security" && decision?.allowed === true) {
        req.staffPlan = decision;
        return next();
      }
      // Financial routes use continuity for owners. Delegated room work also needs PMS.
      if (["roomPay","roomCheckout"].includes(req.staffTask)) alsoRequired.push("pms");
      if (validDecision(decision) && (!decision.managed || alsoRequired.every(key => decision.capabilities[key] === true))) {
        req.staffPlan = decision;
        return next();
      }
      if (decision?.reason === "tenant_restricted") {
        return res.status(403).json({success:false, code:"TASK8_TENANT_RESTRICTED", message:"Business access is suspended or awaiting approval."});
      }
      return res.status(403).json({ success: false, code: "TASK8_ENTITLEMENT_DENIED", message: "Your current access does not include this action. Existing financial records and completion duties remain available with the appropriate role." });
    } catch (_error) {
      return res.status(503).json({ success: false, code: "TASK8_ENTITLEMENTS_UNAVAILABLE", message: "Access could not be checked. Retry shortly." });
    }
  };
}

module.exports = { issueStaffLogin, projectFeatures, requirements, canUse, createStaffEntitlementGuard, operationForRequest, capabilityForPermission, CONTINUITY_ROUTES };
