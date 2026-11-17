"use strict";

// Explicit composition only: no environment, pool, application mount, timer or
// worker is created on import. The database gates remain independently authoritative.
function fail(code) { throw Object.assign(new Error(code), { code }); }
function createDomainVerificationComposition({ enabled = false, transaction, sessions, compare,
  allowedOrigins, admitAdmin, createProbe } = {}) {
  if (enabled !== true) fail("TASK8_DOMAIN_COMPOSITION_DISABLED");
  if (typeof transaction !== "function" || typeof admitAdmin !== "function"
    || createProbe !== undefined && typeof createProbe !== "function") fail("TASK8_DOMAIN_COMPOSITION_CONFIGURATION_INVALID");
  const { createPlatformAdminBoundary } = require("./platform-admin-boundary");
  const { createDomainVerificationStore } = require("./domain-verification-store");
  const { createDomainVerificationWorkflow } = require("./domain-verification-workflow");
  const { createDomainVerificationAdminRouter } = require("./domain-verification-router");
  const boundary = createPlatformAdminBoundary({ enabled: true, sessions, compare });
  const store = createDomainVerificationStore(transaction);
  const workflow = createDomainVerificationWorkflow({ enabled: true, store, createProbe });
  const adminRouter = createDomainVerificationAdminRouter({ enabled: true, workflow,
    requirePlatformSession: boundary.requirePlatformSession, allowedOrigins, admitAdmin });
  // `observe` is for a trusted worker only. It has no HTTP route and starts no
  // loop; SQL must authorize the current stored job and commit the lease first.
  return Object.freeze({ adminRouter, observe: jobId => workflow.observe(jobId) });
}

module.exports = { createDomainVerificationComposition };
