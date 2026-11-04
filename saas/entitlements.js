"use strict";

const { hasPermission } = require("../utils/permissions");
const { resolveRoutePermission } = require("../middleware/enforce-route-permission");
const { readSaasConfig } = require("./config");
const { createSaasStore } = require("./store");
const staffPolicies = require("../utils/staff-route-permissions");

// Each exception names a reviewed existing route. An unrelated URL with a
// financial-sounding suffix must not acquire a commercial bypass.
const CONTINUITY_ROUTES = Object.freeze({
  "POST /api/staff/logout": "security",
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

function createStaffEntitlementGuard({ config = readSaasConfig, store = createSaasStore() } = {}) {
  return async function guard(req, res, next) {
    if (!config().entitlementEnforcementEnabled) return next();
    try {
      const permission = resolveRoutePermission(req.method, req.originalUrl || req.url);
      const capability = capabilityForPermission(permission);
      const decision = await canUse(capability, { principal: req.authPrincipal, session: req.authSession,
        tenant: req.tenant, property: req.property }, { permission, operation: operationForRequest(req),
        evaluate: (feature, operation) => store.canUse(req, feature, operation) });
      if (decision?.allowed === true) return next();
      return res.status(403).json({ success: false, code: "TASK8_ENTITLEMENT_DENIED", message: "Your current access does not include this action. Existing financial records and completion duties remain available with the appropriate role." });
    } catch (_error) {
      return res.status(503).json({ success: false, code: "TASK8_ENTITLEMENTS_UNAVAILABLE", message: "Access could not be checked. Retry shortly." });
    }
  };
}

module.exports = { canUse, createStaffEntitlementGuard, operationForRequest, capabilityForPermission, CONTINUITY_ROUTES };
