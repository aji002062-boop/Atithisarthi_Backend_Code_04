"use strict";

// An unknown POST is never retried. This workflow can only fetch two existing
// provider objects and atomically record their association with the old intent.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DIGEST = /^[a-f0-9]{64}$/;
const ID = prefix => new RegExp(`^${prefix}_[A-Za-z0-9]{1,80}$`);
const DISPOSITIONS = ["retain_hold", "external_action_required", "linked_invoice_recorded"];
const SUBSCRIPTION_FIELDS = ["id", "entity", "planId", "status", "totalCount", "paidCount", "quantity", "currentStart", "currentEnd", "startAt", "endedAt", "attemptId"];
const PLAN_FIELDS = ["id", "entity", "name", "amountMinor", "currency", "interval", "billingInterval"];
function fail(code) { throw Object.assign(new Error(code), { code }); }
function check(ok, code = "TASK8_PROVIDER_RECOVERY_INPUT_INVALID") { if (!ok) fail(code); }
function object(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
function exact(value, fields) { check(object(value) && Object.keys(value).sort().join(",") === [...fields].sort().join(",")); }
function timestamp(value) { return typeof value === "string" && Number.isFinite(Date.parse(value)); }
function identity(req) {
  check(req?.authPrincipal?.principal_type === "platform_admin" && UUID.test(req?.authSession?.session_id)
    && /^[1-9][0-9]{0,18}$/.test(String(req?.authSession?.version)), "TASK8_PROVIDER_RECOVERY_SESSION_REQUIRED");
}
function payload(operation, value) {
  check(["unknown.resolve", "hold.disposition"].includes(operation));
  exact(value, operation === "unknown.resolve" ? ["tenantId", "intentId", "providerSubscriptionId", "reason"]
    : ["tenantId", "holdId", "disposition", "reason"]);
  check(UUID.test(value.tenantId) && typeof value.reason === "string" && value.reason.trim().length >= 8 && value.reason.length <= 500);
  if (operation === "unknown.resolve") check(UUID.test(value.intentId) && ID("sub").test(value.providerSubscriptionId));
  else check(UUID.test(value.holdId) && DISPOSITIONS.includes(value.disposition));
}
function command(input, operation) {
  exact(input, ["payload", "idempotencyKey", "stepupToken"]); payload(operation, input.payload);
  check(typeof input.idempotencyKey === "string" && /^[A-Za-z0-9._:-]{8,120}$/.test(input.idempotencyKey)
    && typeof input.stepupToken === "string" && DIGEST.test(input.stepupToken));
}
function safeReceipt(record, expectedRequest, expectedIntent) {
  check(object(record) && UUID.test(record.requestId) && UUID.test(record.intentId)
    && (!expectedRequest || record.requestId === expectedRequest) && (!expectedIntent || record.intentId === expectedIntent)
    && ["pending", "expired", "resolved", "held"].includes(record.state) && record.mode === "test"
    && record.fundsMoved === false && record.entitlementsChanged === false && record.productionActivation === false
    && (record.reasonCode === null || /^TASK8_PROVIDER_RECOVERY_[A-Z_]{1,80}$/.test(record.reasonCode))
    && (record.providerSubscriptionId === null || ID("sub").test(record.providerSubscriptionId))
    && typeof record.duplicate === "boolean", "TASK8_PROVIDER_RECOVERY_STORE_RESULT_INVALID");
  return Object.freeze({ requestId: record.requestId, intentId: record.intentId, state: record.state,
    reasonCode: record.reasonCode, providerSubscriptionId: record.providerSubscriptionId, duplicate: record.duplicate,
    mode: "test", fundsMoved: false, entitlementsChanged: false, productionActivation: false });
}
function context(record, input, now) {
  check(object(record) && record.state === "pending" && UUID.test(record.requestId) && UUID.test(record.fence)
    && record.intentId === input.intentId && ["initiate", "cancel"].includes(record.operation)
    && ID("acc").test(record.accountId) && typeof record.credentialVersion === "string"
    && /^[A-Za-z0-9._-]{1,60}$/.test(record.credentialVersion) && ID("plan").test(record.providerPlanId)
    && record.providerSubscriptionId === input.providerSubscriptionId && UUID.test(record.expectedAttemptId)
    && Number.isSafeInteger(record.totalCount) && record.totalCount >= 1 && record.totalCount <= 1000
    && Number.isSafeInteger(record.amountMinor) && record.amountMinor >= 100 && record.amountMinor <= 4294967295
    && record.currency === "INR" && ["month", "year"].includes(record.billingInterval)
    && timestamp(record.expiresAt) && Date.parse(record.expiresAt) > now && Date.parse(record.expiresAt) <= now + 61000
    && record.mode === "test" && typeof record.duplicate === "boolean", "TASK8_PROVIDER_RECOVERY_CONTEXT_INVALID");
}
function pick(value, fields) { return Object.fromEntries(fields.filter(k => Object.hasOwn(value, k)).map(k => [k, value[k]])); }
function fetched(subscription, plan, claim) {
  check(object(subscription) && object(plan) && subscription.entity === "subscription" && plan.entity === "plan"
    && subscription.id === claim.providerSubscriptionId && subscription.planId === claim.providerPlanId
    && subscription.attemptId === claim.expectedAttemptId && subscription.totalCount === claim.totalCount && subscription.quantity === 1
    && ["created", "authenticated", "active", "pending", "halted", "cancelled", "completed", "expired", "paused", "resumed"].includes(subscription.status)
    && Number.isSafeInteger(subscription.paidCount) && subscription.paidCount >= 0 && subscription.paidCount <= subscription.totalCount
    && ["currentStart", "currentEnd", "startAt", "endedAt"].every(k => subscription[k] === null || Number.isSafeInteger(subscription[k]) && subscription[k] >= 0)
    && plan.id === claim.providerPlanId && typeof plan.name === "string" && plan.name.length >= 1 && plan.name.length <= 255
    && plan.amountMinor === claim.amountMinor && plan.currency === claim.currency && plan.interval === claim.billingInterval && plan.billingInterval === 1,
  "TASK8_PROVIDER_RECOVERY_ENTITY_MISMATCH");
}

function createProviderRecoveryWorkflow({ enabled = false, store, resolveClient, reauthenticate, now = Date.now } = {}) {
  check(typeof enabled === "boolean" && typeof now === "function", "TASK8_PROVIDER_RECOVERY_CONFIGURATION_INVALID");
  if (enabled) check(["issueStepup", "prepareUnknown", "finishUnknown", "disposeHold", "readRequest"].every(k => typeof store?.[k] === "function")
    && typeof resolveClient === "function" && typeof reauthenticate === "function", "TASK8_PROVIDER_RECOVERY_DEPENDENCIES_REQUIRED");
  const ready = req => { check(enabled, "TASK8_PROVIDER_RECOVERY_DISABLED"); identity(req); };
  return Object.freeze({
    async issueStepup(req, input) {
      ready(req); exact(input, ["operation", "payload", "password"]); payload(input.operation, input.payload);
      check(typeof input.password === "string" && input.password.length >= 8 && input.password.length <= 256);
      check(await reauthenticate(req, input.password) === true, "TASK8_PROVIDER_RECOVERY_REAUTHENTICATION_FAILED");
      const record = await store.issueStepup(req, input.operation, input.payload);
      check(object(record) && DIGEST.test(record.token) && timestamp(record.expiresAt), "TASK8_PROVIDER_RECOVERY_STORE_RESULT_INVALID");
      return Object.freeze({ token: record.token, expiresAt: record.expiresAt });
    },
    async resolveUnknown(req, input) {
      ready(req); command(input, "unknown.resolve");
      // This awaits the preparation transaction COMMIT before either GET.
      const claim = await store.prepareUnknown(req, input);
      if (claim?.state !== "pending" || !claim?.fence) return safeReceipt(claim, null, input.payload.intentId);
      const started = now(); context(claim, input.payload, started);
      let observation;
      try {
        const client = await resolveClient(claim.accountId, claim.credentialVersion);
        check(client?.provider === "razorpay" && client.mode === "test" && client.accountId === claim.accountId
          && client.credentialVersion === claim.credentialVersion && typeof client.fetchSubscription === "function" && typeof client.fetchPlan === "function",
        "TASK8_PROVIDER_RECOVERY_ENTITY_MISMATCH");
        const subscription = await client.fetchSubscription(claim.providerSubscriptionId);
        check(now() - started < 30000 && now() < Date.parse(claim.expiresAt), "TASK8_PROVIDER_RECOVERY_READ_UNAVAILABLE");
        const plan = await client.fetchPlan(claim.providerPlanId);
        fetched(subscription, plan, claim);
        const observed = now();
        check(observed >= started && observed - started < 30000 && observed < Date.parse(claim.expiresAt), "TASK8_PROVIDER_RECOVERY_READ_UNAVAILABLE");
        observation = { kind: "observed", accountId: claim.accountId, credentialVersion: claim.credentialVersion,
          observedAt: new Date(observed).toISOString(), subscription: pick(subscription, SUBSCRIPTION_FIELDS), plan: pick(plan, PLAN_FIELDS) };
      } catch (error) {
        observation = { kind: "unavailable", code: error?.code === "TASK8_PROVIDER_RECOVERY_ENTITY_MISMATCH"
          ? "TASK8_PROVIDER_RECOVERY_ENTITY_MISMATCH" : "TASK8_PROVIDER_RECOVERY_READ_UNAVAILABLE" };
      }
      let result;
      try { result = await store.finishUnknown(req, claim.requestId, claim.fence, observation); }
      catch { fail("TASK8_PROVIDER_RECOVERY_PERSISTENCE_UNCERTAIN"); }
      return safeReceipt(result, claim.requestId, claim.intentId);
    },
    async disposeHold(req, input) {
      ready(req); command(input, "hold.disposition"); const record = await store.disposeHold(req, input);
      check(object(record) && UUID.test(record.dispositionId) && record.holdId === input.payload.holdId
        && record.disposition === input.payload.disposition && (record.disposition === "linked_invoice_recorded" ? UUID.test(record.invoiceId) : record.invoiceId === null)
        && record.mode === "test" && record.fundsMoved === false && record.entitlementsChanged === false && record.holdReleased === false
        && record.productionActivation === false, "TASK8_PROVIDER_RECOVERY_STORE_RESULT_INVALID");
      return Object.freeze({ dispositionId: record.dispositionId, holdId: record.holdId, disposition: record.disposition, invoiceId: record.invoiceId,
        mode: "test", fundsMoved: false, entitlementsChanged: false, holdReleased: false, productionActivation: false });
    },
    async readRequest(req, input) {
      ready(req); exact(input, ["tenantId", "requestId"]); check(UUID.test(input.tenantId) && UUID.test(input.requestId));
      return safeReceipt(await store.readRequest(req, input.tenantId, input.requestId), input.requestId);
    }
  });
}

module.exports = { createProviderRecoveryWorkflow };
