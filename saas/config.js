"use strict";

// Independent from engineering rollout flags and guest payment configuration.
function readSaasConfig(source = process.env) {
  return Object.freeze({
    controlPlaneEnabled: source.TASK8_CONTROL_PLANE_ENABLED === "true",
    entitlementEnforcementEnabled: source.TASK8_ENTITLEMENT_ENFORCEMENT_ENABLED === "true",
    // Global activation stays locked. Reviewed guest sites are authorized per property.
    productionActivationEnabled: false,
    providerBillingEnabled: false,
    notificationDeliveryEnabled: false
  });
}

module.exports = { readSaasConfig };
