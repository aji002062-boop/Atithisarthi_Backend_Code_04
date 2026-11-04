"use strict";

const express = require("express");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const rateLimit = require("express-rate-limit");
const auth = require("../utils/auth-session");
const { env } = require("../config/env");
const { readSaasConfig } = require("./config");
const { createSaasStore } = require("./store");
const { parseCommand, ownerSchema } = require("./protocol");
const { createMockBillingAdapter } = require("./mock-billing-adapter");

function task8Error(code, status = 403) { return Object.assign(new Error(code), { code, status }); }

function safeFailure(error) {
  // Only exact application error identifiers can influence the public response.
  const sqlApplicationCode = error?.code === "P0001" && /^TASK8_[A-Z_]+$/.test(String(error?.message || "")) ? error.message : "";
  const code = sqlApplicationCode || String(error?.code || "");
  if (error?.name === "ZodError" || ["22023", "22P02", "23514", "23503"].includes(code) || code === "TASK8_INPUT_INVALID") return { status: 400, code: "TASK8_INPUT_INVALID", message: "Check the configuration fields and try again." };
  if (["23505", "40001", "40P01"].includes(code) || /CONFLICT|REVISION|IDEMPOTENCY/.test(code)) return { status: 409, code: "TASK8_CONFLICT", message: "This request conflicts with saved data. Reload the latest configuration before retrying." };
  if (/^TASK8_(?:INVALID|.*_INVALID|.*_REQUIRED|.*_NOT_APPLICABLE)$/.test(code) && !/STEPUP|GRANT|SESSION|AUTH/.test(code)) return { status: 400, code: "TASK8_INPUT_INVALID", message: "Check the configuration fields and try again." };
  if (["42P01", "42883", "3F000"].includes(code)) return { status: 503, code: "TASK8_SCHEMA_UNAVAILABLE", message: "The control-plane database package has not been installed in this environment." };
  if (["42501", "P0001"].includes(code)) return { status: 403, code: "TASK8_ACTION_REJECTED", message: "This action was rejected. Check your scope, recent authentication and readiness requirements." };
  if (/^TASK8_[A-Z_]+$/.test(code)) return { status: code === "TASK8_DISABLED" ? 503 : (error.status || 403), code, message: code === "TASK8_DISABLED" ? "The SaaS control plane is disabled in this environment." : "This request is not authorized or its requirements are incomplete." };
  return { status: 500, code: "TASK8_UNAVAILABLE", message: "The control plane could not complete the request. Retry using the same request identity." };
}

function createSaasRouter({ sessions = auth, store = createSaasStore(), config = readSaasConfig,
  compare = bcrypt.compare, hash = bcrypt.hash, credentialSecret = () => env.refreshTokenHmacSecret,
  limiter = rateLimit({ windowMs: 15 * 60000, limit: 60, standardHeaders: true, legacyHeaders: false }),
  stepupLimiter = rateLimit({ windowMs: 15 * 60000, limit: 8, standardHeaders: true, legacyHeaders: false }) } = {}) {
  const router = express.Router();
  const guarded = handler => async (req, res) => {
    try { return await handler(req, res); }
    catch (error) { const failure = safeFailure(error); return res.status(failure.status).json({ success: false, code: failure.code, message: failure.message }); }
  };
  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!config().controlPlaneEnabled) return res.status(503).json({ success: false, code: "TASK8_DISABLED", message: "The SaaS control plane is disabled in this environment." });
    return next();
  });
  router.use(limiter);
  router.use(async (req, res, next) => {
    try {
      const header = String(req.headers.authorization || "");
      if (!header.startsWith("Bearer ")) throw task8Error("TASK8_SESSION_REQUIRED", 401);
      const decoded = sessions.verifyAccessToken(header.slice(7).trim());
      if (decoded.principal_type !== "platform_admin") throw task8Error("TASK8_PLATFORM_REQUIRED");
      const principal = await sessions.validateSession(decoded);
      sessions.assertAccessPrincipalBinding(decoded, principal);
      if (principal.principal_type !== "platform_admin") throw task8Error("TASK8_PLATFORM_REQUIRED");
      req.authPrincipal = Object.freeze({ ...principal });
      req.authSession = Object.freeze({ session_id: String(principal.session_id), version: String(principal.version) });
      return next();
    } catch (error) { return res.status(error.status || 401).json({ success: false, code: "TASK8_SESSION_REQUIRED", message: "A current platform administrator session is required." }); }
  });

  async function reauthenticate(req, password) {
    const candidate = await sessions.getAdminLoginPrincipal(req.authPrincipal.email);
    if (!candidate || String(candidate.principal_id) !== String(req.authPrincipal.principal_id) ||
      !(await compare(password, candidate.password_hash))) throw task8Error("TASK8_REAUTHENTICATION_FAILED", 401);
  }

  router.get("/overview", guarded(async (req, res) => res.json({ success: true, data: await store.execute(req, { operation: "overview", payload: {} }),
    safety: { productionActivationEnabled: false, providerBillingEnabled: false, notificationDeliveryEnabled: false } })));
  router.post("/command", guarded(async (req, res) => {
    const command = parseCommand(req.body);
    return res.json({ success: true, data: await store.execute(req, command) });
  }));
  router.post("/test-billing-evidence", guarded(async (req, res) => {
    const input = req.body;
    if (!input || typeof input !== "object" || Object.keys(input).sort().join(",") !== "event,idempotencyKey,signature,stepupToken") throw task8Error("TASK8_INPUT_INVALID", 400);
    const adapter = createMockBillingAdapter(process.env.TASK8_MOCK_BILLING_SIGNING_SECRET);
    const payload = adapter.verifyEvidence(input.event, input.signature);
    const command = parseCommand({ operation: "payments.record", payload, idempotencyKey: input.idempotencyKey, stepupToken: input.stepupToken });
    return res.json({ success: true, data: await store.execute(req, command), providerVerified: false, customerCharged: false });
  }));
  router.post("/step-up", stepupLimiter, guarded(async (req, res) => {
    const command = parseCommand(req.body, { stepup: true });
    await reauthenticate(req, command.password);
    return res.json({ success: true, data: await store.stepup(req, { operation: command.operation, payload: command.payload }) });
  }));
  router.post("/owners", stepupLimiter, guarded(async (req, res) => {
    const input = ownerSchema.parse(req.body);
    await reauthenticate(req, input.password);
    const secret = String(credentialSecret() || "");
    if (secret.length < 32) throw task8Error("TASK8_CREDENTIAL_BINDING_UNAVAILABLE", 503);
    const credentialDigest = crypto.createHmac("sha256", secret).update(JSON.stringify(["task8-owner-v1", input.tenantId, input.propertyId, input.displayName, input.newPin])).digest("hex");
    const payload = { tenantId: input.tenantId, propertyId: input.propertyId, displayName: input.displayName, credentialDigest };
    const proof = await store.stepup(req, { operation: "owner.register", payload });
    const bcryptHash = await hash(input.newPin, 12);
    return res.json({ success: true, data: await store.registerOwner(req, { ...payload, bcryptHash, idempotencyKey: input.idempotencyKey, stepupToken: proof.token }) });
  }));
  return router;
}

module.exports = { createSaasRouter, safeFailure };
