"use strict";

// Disabled and unmounted infrastructure. A durable SQL claim must commit before
// a provider mutation. Provider evidence alone does not change paid-through rights.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROVIDER_ID = prefix => new RegExp(`^${prefix}_[A-Za-z0-9]{1,80}$`);
const DIGEST = /^[a-f0-9]{64}$/;
function fail(code) { throw Object.assign(new Error(code), { code }); }
function check(value, code = "TASK8_PROVIDER_INPUT_INVALID") { if (!value) fail(code); }
function isObject(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
function exact(value, names) {
  check(isObject(value) && Object.keys(value).sort().join(",") === [...names].sort().join(","));
}
function requestIdentity(req) {
  check(req?.authPrincipal?.principal_type === "platform_admin" && UUID.test(req?.authSession?.session_id)
    && /^[1-9][0-9]{0,18}$/.test(String(req?.authSession?.version)), "TASK8_PROVIDER_SESSION_REQUIRED");
}
function commandPayload(operation, payload) {
  check(["initiate", "cancel"].includes(operation));
  exact(payload, operation === "initiate" ? ["tenantId", "contractId", "planMappingId", "totalCount", "reason"]
    : ["tenantId", "intentId", "reason"]);
  check(UUID.test(payload.tenantId) && typeof payload.reason === "string" && payload.reason.trim().length >= 8 && payload.reason.length <= 500);
  if (operation === "initiate") check(UUID.test(payload.contractId) && UUID.test(payload.planMappingId)
    && Number.isSafeInteger(payload.totalCount) && payload.totalCount >= 1 && payload.totalCount <= 1000);
  else check(UUID.test(payload.intentId));
  return payload;
}
function publicState(record, identity) {
  check(isObject(record) && typeof record.state === "string" && typeof record[identity] === "string"
    && UUID.test(record[identity]), "TASK8_PROVIDER_STORE_RESULT_INVALID");
  return Object.freeze({ [identity]: record[identity], state: record.state,
    ...(typeof record.duplicate === "boolean" ? { duplicate: record.duplicate } : {}), mode: "test", entitlementChanged: false });
}
function claimBinding(claim) {
  check(isObject(claim) && PROVIDER_ID("acc").test(claim.accountId)
    && typeof claim.credentialVersion === "string" && /^[A-Za-z0-9._-]{1,80}$/.test(claim.credentialVersion)
    && PROVIDER_ID("plan").test(claim.providerPlanId) && DIGEST.test(claim.termsDigest)
    && Number.isSafeInteger(claim.amountMinor) && claim.amountMinor >= 100 && claim.amountMinor <= 4294967295
    && claim.currency === "INR" && ["month", "year"].includes(claim.billingInterval)
    && Number.isSafeInteger(claim.totalCount) && claim.totalCount >= 1
    && claim.totalCount <= (claim.billingInterval === "year" ? 100 : 1000), "TASK8_PROVIDER_BINDING_INVALID");
}
function matchPlan(plan, claim) {
  check(plan?.id === claim.providerPlanId && plan.amountMinor === claim.amountMinor && plan.currency === claim.currency
    && plan.interval === claim.billingInterval && plan.billingInterval === 1, "TASK8_PROVIDER_PLAN_MISMATCH");
}
function matchSubscription(subscription, claim) {
  check(subscription?.id === claim.providerSubscriptionId && subscription.planId === claim.providerPlanId
    && subscription.quantity === 1 && subscription.totalCount === claim.totalCount, "TASK8_PROVIDER_SUBSCRIPTION_MISMATCH");
}

const PROJECTION_POLICY = "CONTRACT_UTC_ORIGINAL_ANCHOR_V1";
function schedulePayload(payload) {
  exact(payload, ["tenantId", "intentId", "policy", "reason"]);
  check(UUID.test(payload.tenantId) && UUID.test(payload.intentId) && payload.policy === PROJECTION_POLICY
    && typeof payload.reason === "string" && payload.reason.trim().length >= 8 && payload.reason.length <= 500);
  return payload;
}
function timestamp(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    && Number.isFinite(Date.parse(value));
}
function projectedState(record, eventId) {
  check(isObject(record) && record.eventId === eventId && UUID.test(record.eventId)
    && ["pending", "processing", "reconciled", "ignored", "quarantine"].includes(record.state)
    && ["projected", "held", "duplicate", "metadata"].includes(record.projectionState)
    && ["providerEvidenceRecorded", "canonicalInvoiceProjected", "entitlementsChanged"].every(key => typeof record[key] === "boolean")
    && (record.invoiceId === undefined || record.invoiceId === null || UUID.test(record.invoiceId))
    && (record.paidThrough === undefined || record.paidThrough === null || timestamp(record.paidThrough))
    && (record.reasonCode === undefined || typeof record.reasonCode === "string" && /^TASK8_PROVIDER_PROJECTION_[A-Z_]{1,80}$/.test(record.reasonCode))
    && (!record.entitlementsChanged || record.canonicalInvoiceProjected && record.projectionState === "projected"
      && UUID.test(record.invoiceId) && timestamp(record.paidThrough)), "TASK8_PROVIDER_PROJECTION_RESULT_INVALID");
  return Object.freeze({ eventId, state: record.state, mode: "test", billingSource: "razorpay_test",
    entitlementChanged: record.entitlementsChanged, providerEvidenceRecorded: record.providerEvidenceRecorded,
    canonicalInvoiceProjected: record.canonicalInvoiceProjected, projectionState: record.projectionState,
    ...(record.invoiceId ? { invoiceId: record.invoiceId } : {}),
    ...(record.paidThrough !== undefined ? { paidThrough: record.paidThrough } : {}),
    ...(record.reasonCode !== undefined ? { reasonCode: record.reasonCode } : {}),
    ...(typeof record.duplicate === "boolean" ? { duplicate: record.duplicate } : {}), productionBillingEnabled: false });
}

function createProviderTestWorkflow({ enabled = false, store, resolveClient, reauthenticate,
  projectionEnabled = false, projectionStore } = {}) {
  const methods = ["issueStepup", "admin", "dispatchClaim", "dispatchFinish", "ingest", "reconcileClaim", "reconcileFinish"];
  check(enabled === true, "TASK8_PROVIDER_DISABLED");
  check(store && methods.every(name => typeof store[name] === "function")
    && typeof resolveClient === "function" && typeof reauthenticate === "function", "TASK8_PROVIDER_WORKFLOW_UNAVAILABLE");
  check(typeof projectionEnabled === "boolean", "TASK8_PROVIDER_PROJECTION_CONFIGURATION_INVALID");
  const projectionMethods = ["issueScheduleStepup", "approveSchedule", "reconcileAndProject", "readProjection"];
  check(!projectionEnabled || projectionStore && projectionMethods.every(name => typeof projectionStore[name] === "function"),
    "TASK8_PROVIDER_PROJECTION_STORE_UNAVAILABLE");
  const requireProjection = () => check(projectionEnabled, "TASK8_PROVIDER_PROJECTION_DISABLED");
  const clientFor = async binding => {
    const client = await resolveClient(binding.accountId, binding.credentialVersion);
    check(client?.provider === "razorpay" && client.mode === "test" && client.accountId === binding.accountId
      && client.credentialVersion === binding.credentialVersion, "TASK8_PROVIDER_CREDENTIAL_BINDING_MISMATCH");
    return client;
  };
  const finishDispatch = async (claim, state, evidence) => {
    try { return publicState(await store.dispatchFinish(claim.intentId, claim.fence, state, evidence), "intentId"); }
    catch { fail("TASK8_PROVIDER_PERSISTENCE_UNCERTAIN"); }
  };
  const finishReconcile = async (claim, state, evidence) => {
    try {
      if (projectionEnabled && state === "reconciled" && claim.eventType === "subscription.charged") {
        return projectedState(await projectionStore.reconcileAndProject(claim.eventId, claim.fence, evidence), claim.eventId);
      }
      return publicState(await store.reconcileFinish(claim.eventId, claim.fence, state, evidence), "eventId");
    }
    catch { fail("TASK8_PROVIDER_PERSISTENCE_UNCERTAIN"); }
  };
  return Object.freeze({
    async issueScheduleStepup(req, input) {
      requireProjection(); requestIdentity(req);
      exact(input, ["payload", "password"]); schedulePayload(input.payload);
      check(typeof input.password === "string" && input.password.length >= 8 && input.password.length <= 256);
      check(await reauthenticate(req, input.password) === true, "TASK8_PROVIDER_REAUTHENTICATION_FAILED");
      const record = await projectionStore.issueScheduleStepup(req, input.payload);
      check(isObject(record) && typeof record.token === "string" && DIGEST.test(record.token) && timestamp(record.expiresAt),
        "TASK8_PROVIDER_PROJECTION_RESULT_INVALID");
      return Object.freeze({ token: record.token, expiresAt: record.expiresAt });
    },
    async approveSchedule(req, input) {
      requireProjection(); requestIdentity(req);
      exact(input, ["payload", "idempotencyKey", "stepupToken"]); schedulePayload(input.payload);
      check(typeof input.idempotencyKey === "string" && /^[A-Za-z0-9._:-]{8,120}$/.test(input.idempotencyKey)
        && typeof input.stepupToken === "string" && DIGEST.test(input.stepupToken));
      const record = await projectionStore.approveSchedule(req, input);
      check(isObject(record) && UUID.test(record.scheduleId) && record.intentId === input.payload.intentId
        && typeof record.duplicate === "boolean", "TASK8_PROVIDER_PROJECTION_RESULT_INVALID");
      return Object.freeze({ scheduleId: record.scheduleId, intentId: record.intentId, duplicate: record.duplicate,
        policy: PROJECTION_POLICY, mode: "test", entitlementChanged: false, productionBillingEnabled: false });
    },
    async readProjection(req, input) {
      requireProjection(); requestIdentity(req); exact(input, ["tenantId"]); check(UUID.test(input.tenantId));
      const record = await projectionStore.readProjection(req, input.tenantId);
      check(isObject(record) && record.tenantId === input.tenantId && record.mode === "test"
        && record.billingSource === "razorpay_test" && record.productionBillingEnabled === false
        && (record.paidThrough === null || timestamp(record.paidThrough))
        && ["projectedPeriods", "heldPeriods"].every(key => Number.isSafeInteger(record[key]) && record[key] >= 0),
      "TASK8_PROVIDER_PROJECTION_RESULT_INVALID");
      return Object.freeze({ tenantId: input.tenantId, mode: "test", billingSource: "razorpay_test",
        paidThrough: record.paidThrough, projectedPeriods: record.projectedPeriods, heldPeriods: record.heldPeriods,
        productionBillingEnabled: false });
    },
    async issueStepup(req, input) {
      requestIdentity(req);
      exact(input, ["operation", "payload", "password"]);
      const payload = commandPayload(input.operation, input.payload);
      check(typeof input.password === "string" && input.password.length >= 8 && input.password.length <= 256);
      // Same-principal bcrypt verification is supplied by the authenticated server.
      check(await reauthenticate(req, input.password) === true, "TASK8_PROVIDER_REAUTHENTICATION_FAILED");
      return store.issueStepup(req, input.operation, payload);
    },
    async prepare(req, input) {
      requestIdentity(req);
      exact(input, ["operation", "payload", "idempotencyKey", "stepupToken"]);
      commandPayload(input.operation, input.payload);
      check(typeof input.idempotencyKey === "string" && /^[A-Za-z0-9._:-]{8,120}$/.test(input.idempotencyKey)
        && typeof input.stepupToken === "string" && DIGEST.test(input.stepupToken));
      return publicState(await store.admin(req, input), "intentId");
    },
    async dispatch(intentId) {
      check(typeof intentId === "string" && UUID.test(intentId));
      const claim = await store.dispatchClaim(intentId);
      check(claim?.intentId === intentId, "TASK8_PROVIDER_STORE_RESULT_INVALID");
      if (!claim.fence) return publicState(claim, "intentId");
      check(UUID.test(claim.fence) && claim.state === "dispatching", "TASK8_PROVIDER_STORE_RESULT_INVALID");
      let mutationAttempted = false;
      let subscription;
      try {
        claimBinding(claim);
        const client = await clientFor(claim);
        const plan = await client.fetchPlan(claim.providerPlanId);
        matchPlan(plan, claim);
        if (claim.operation === "initiate") {
          mutationAttempted = true;
          subscription = await client.createSubscription({ planId: claim.providerPlanId, totalCount: claim.totalCount, attemptId: claim.intentId });
          check(PROVIDER_ID("sub").test(subscription?.id) && subscription.planId === claim.providerPlanId
            && subscription.quantity === 1 && subscription.totalCount === claim.totalCount
            && subscription.attemptId === claim.intentId, "TASK8_PROVIDER_SUBSCRIPTION_MISMATCH");
        } else if (claim.operation === "cancel") {
          matchSubscription(await client.fetchSubscription(claim.providerSubscriptionId), claim);
          mutationAttempted = true;
          subscription = await client.cancelSubscription({ subscriptionId: claim.providerSubscriptionId });
          matchSubscription(subscription, claim);
        } else fail("TASK8_PROVIDER_OPERATION_INVALID");
      } catch (error) {
        const state = mutationAttempted && error?.ambiguous !== false ? "unknown" : "rejected";
        return finishDispatch(claim, state, { code: state === "unknown" ? "TASK8_PROVIDER_OUTCOME_UNKNOWN" : "TASK8_PROVIDER_PRECHECK_OR_REQUEST_REJECTED" });
      }
      // If this commit fails, do not repeat the provider POST. Expired claims become unknown.
      return finishDispatch(claim, "bound", subscription);
    },
    async ingest(binding, input) {
      exact(binding, ["accountId", "credentialVersion"]);
      exact(input, ["rawBody", "signature", "eventId"]);
      const client = await clientFor(binding);
      const event = client.verifyWebhook(input);
      // Acknowledge only after this transaction commits; never keep the raw body.
      return publicState(await store.ingest(binding.accountId, binding.credentialVersion, event), "eventId");
    },
    async reconcile(eventId) {
      check(typeof eventId === "string" && UUID.test(eventId));
      const claim = await store.reconcileClaim(eventId);
      check(claim?.eventId === eventId, "TASK8_PROVIDER_STORE_RESULT_INVALID");
      if (!claim.fence) return publicState(claim, "eventId");
      check(UUID.test(claim.fence) && claim.state === "processing", "TASK8_PROVIDER_STORE_RESULT_INVALID");
      let evidence;
      try {
        claimBinding(claim);
        check(PROVIDER_ID("sub").test(claim.providerSubscriptionId), "TASK8_PROVIDER_BINDING_INVALID");
        const client = await clientFor(claim);
        const [subscription, plan] = await Promise.all([
          client.fetchSubscription(claim.providerSubscriptionId), client.fetchPlan(claim.providerPlanId)
        ]);
        matchSubscription(subscription, claim);
        matchPlan(plan, claim);
        evidence = { subscription, plan, payment: null, invoice: null };
        if (claim.eventType === "subscription.charged") {
          check(PROVIDER_ID("pay").test(claim.providerPaymentId), "TASK8_PROVIDER_CAPTURE_MISMATCH");
          const payment = await client.fetchPayment(claim.providerPaymentId);
          check(payment?.id === claim.providerPaymentId && PROVIDER_ID("inv").test(payment.invoiceId)
            && payment.status === "captured" && payment.captured === true && payment.amountRefunded === 0
            && payment.amountMinor === claim.amountMinor && payment.currency === claim.currency, "TASK8_PROVIDER_CAPTURE_MISMATCH");
          const invoice = await client.fetchInvoice(payment.invoiceId);
          check(invoice?.id === payment.invoiceId && invoice.subscriptionId === claim.providerSubscriptionId
            && invoice.paymentId === payment.id && invoice.status === "paid" && invoice.amountMinor === claim.amountMinor
            && invoice.amountPaidMinor === claim.amountMinor && invoice.currency === claim.currency
            && Number.isSafeInteger(invoice.billingStart) && invoice.billingStart >= 0
            && Number.isSafeInteger(invoice.billingEnd) && invoice.billingEnd > invoice.billingStart,
          "TASK8_PROVIDER_INVOICE_MISMATCH");
          evidence.payment = payment;
          evidence.invoice = invoice;
        }
      } catch (error) {
        if (error?.code === "TASK8_PROVIDER_READ_UNAVAILABLE") {
          return finishReconcile(claim, "retry", { code: "TASK8_PROVIDER_READ_UNAVAILABLE" });
        }
        return finishReconcile(claim, "quarantine", { code: "TASK8_PROVIDER_RECONCILIATION_MISMATCH_OR_UNAVAILABLE" });
      }
      // This is provider evidence acceptance only. Canonical invoice/paid-through projection is gated separately.
      return finishReconcile(claim, "reconciled", evidence);
    }
  });
}

module.exports = { createProviderTestWorkflow };
