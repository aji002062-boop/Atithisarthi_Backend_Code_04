"use strict";

const { readSaasConfig } = require("./config");

// Opt-in control-plane mode removes blanket legacy platform operational access.
// Staff routes retain their existing scoped sessions and business behavior.
function createLegacyAdminFence(config = readSaasConfig) {
  return function fenceLegacyAdmin(req, res, next) {
    if (!config().controlPlaneEnabled) return next();
    return res.status(403).json({ success: false, code: "TASK8_SCOPED_ADMIN_REQUIRED",
      message: "Use the SaaS control plane for platform administration. Hotel operations require a scoped hotel session." });
  };
}

module.exports = { createLegacyAdminFence };
