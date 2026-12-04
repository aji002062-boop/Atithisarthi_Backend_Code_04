"use strict";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const fault = code => Object.assign(new Error(code), { code });
function check(ok, code = "TASK8_PROVIDER_REVIEW_INPUT_INVALID") { if (!ok) throw fault(code); }
const object = v => v !== null && typeof v === "object" && !Array.isArray(v);
const exact = (v, keys) => check(object(v) && Object.keys(v).sort().join(",") === [...keys].sort().join(","));
const uuid = v => typeof v === "string" && UUID.test(v);
const KINDS = ["intents", "holds", "mappings", "mandates"];
function session(req) { check(req?.authPrincipal?.principal_type === "platform_admin" && uuid(req?.authSession?.session_id)
  && /^[1-9][0-9]{0,18}$/.test(String(req?.authSession?.version)) && BigInt(req.authSession.version) <= 9223372036854775807n, "TASK8_PROVIDER_REVIEW_SESSION_REQUIRED"); }
function context(r, input) {
  check(object(r) && r.tenantId === input.tenantId && r.intentId === input.intentId && uuid(r.contractId)
    && /^acc_[A-Za-z0-9]{1,80}$/.test(r.accountId) && /^[A-Za-z0-9._-]{1,60}$/.test(r.credentialVersion)
    && /^sub_[A-Za-z0-9]{1,80}$/.test(r.subscriptionId) && /^plan_[A-Za-z0-9]{1,80}$/.test(r.providerPlanId)
    && Number.isSafeInteger(r.totalCount) && r.totalCount >= 1 && r.totalCount <= 1000 && Number.isSafeInteger(r.totalMinor) && r.totalMinor >= 100
    && r.totalMinor <= 4294967295 && ["month", "year"].includes(r.interval) && typeof r.planName === "string" && r.planName.length <= 250
    && r.mode === "test" && r.productionActivationApproved === false, "TASK8_PROVIDER_REVIEW_CONTEXT_INVALID"); return Object.freeze({ ...r });
}
function same(left, right) { return ["tenantId", "intentId", "contractId", "accountId", "credentialVersion", "subscriptionId", "providerPlanId", "totalCount", "totalMinor", "interval", "planName"].every(k => left[k] === right[k]); }
function createProviderReviewWorkflow({ enabled = false, store, resolveClient, resolveCheckout, reauthenticate, now = Date.now } = {}) {
  check(typeof enabled === "boolean", "TASK8_PROVIDER_REVIEW_CONFIGURATION_INVALID");
  if (enabled) check(store && ["page", "mandateContext", "recordMandate"].every(k => typeof store[k] === "function")
    && [resolveClient, resolveCheckout, reauthenticate, now].every(f => typeof f === "function"), "TASK8_PROVIDER_REVIEW_CONFIGURATION_INVALID");
  const ready = req => { check(enabled, "TASK8_PROVIDER_REVIEW_DISABLED"); session(req); };
  async function credentials(c) {
    const value = await resolveCheckout(c.accountId, c.credentialVersion);
    check(value?.mode === "test" && value.accountId === c.accountId && value.credentialVersion === c.credentialVersion
      && typeof value.keyId === "string" && /^rzp_test_[A-Za-z0-9]{1,80}$/.test(value.keyId) && typeof value.verify === "function", "TASK8_PROVIDER_REVIEW_BINDING_REJECTED"); return value;
  }
  return Object.freeze({
    async page(req, input) {
      ready(req); exact(input, ["tenantId", "kind", "afterId", "limit"]);
      check(uuid(input.tenantId) && KINDS.includes(input.kind) && (input.afterId === null || uuid(input.afterId)) && Number.isSafeInteger(input.limit) && input.limit >= 1 && input.limit <= 25);
      const r = await store.page(req, input);
      check(object(r) && r.tenantId === input.tenantId && r.kind === input.kind && Array.isArray(r.items) && r.items.length <= input.limit
        && (r.nextCursor === null || uuid(r.nextCursor)) && r.mode === "test" && r.productionActivationApproved === false, "TASK8_PROVIDER_REVIEW_STORE_RESULT_INVALID");
      const fields = { intents: ["id", "contractId", "operation", "state", "subscriptionId", "totalCount", "createdAt"], holds: ["id", "intentId", "reasonCode", "createdAt"],
        mappings: ["id", "planVersionId", "name", "totalCount", "totalMinor", "interval"], mandates: ["id", "intentId", "createdAt"] }[input.kind];
      const items = r.items.map(item => {
        check(object(item) && uuid(item.id) && fields.every(k => Object.hasOwn(item, k)), "TASK8_PROVIDER_REVIEW_STORE_RESULT_INVALID");
        const time = value => typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value));
        if (input.kind === "intents") check(uuid(item.contractId) && ["initiate", "cancel"].includes(item.operation)
          && ["ready", "dispatching", "bound", "unknown", "rejected"].includes(item.state)
          && (item.subscriptionId === null || typeof item.subscriptionId === "string" && /^sub_[A-Za-z0-9]{1,80}$/.test(item.subscriptionId))
          && Number.isSafeInteger(item.totalCount) && item.totalCount >= 1 && item.totalCount <= 1000 && time(item.createdAt), "TASK8_PROVIDER_REVIEW_STORE_RESULT_INVALID");
        if (input.kind === "holds") check(uuid(item.intentId) && typeof item.reasonCode === "string" && /^TASK8_PROVIDER_PROJECTION_[A-Z_]{1,80}$/.test(item.reasonCode)
          && time(item.createdAt), "TASK8_PROVIDER_REVIEW_STORE_RESULT_INVALID");
        if (input.kind === "mappings") check(uuid(item.planVersionId) && typeof item.name === "string" && item.name.length <= 250
          && Number.isSafeInteger(item.totalCount) && item.totalCount >= 1 && item.totalCount <= 1000 && Number.isSafeInteger(item.totalMinor) && item.totalMinor >= 100
          && item.totalMinor <= 4294967295 && ["month", "year"].includes(item.interval), "TASK8_PROVIDER_REVIEW_STORE_RESULT_INVALID");
        if (input.kind === "mandates") check(uuid(item.intentId) && time(item.createdAt), "TASK8_PROVIDER_REVIEW_STORE_RESULT_INVALID");
        return Object.freeze(Object.fromEntries(fields.map(k => [k, item[k]])));
      });
      check(items.every((item, index) => (index === 0 ? input.afterId === null || item.id > input.afterId : item.id > items[index - 1].id))
        && (r.nextCursor === null || items.length === input.limit && r.nextCursor === items.at(-1).id), "TASK8_PROVIDER_REVIEW_STORE_RESULT_INVALID");
      return Object.freeze({ tenantId: input.tenantId, kind: input.kind, items: Object.freeze(items), nextCursor: r.nextCursor, mode: "test", productionActivationApproved: false });
    },
    async prepareMandate(req, input) {
      ready(req); exact(input, ["tenantId", "intentId", "password"]); check(uuid(input.tenantId) && uuid(input.intentId) && typeof input.password === "string" && input.password.length >= 8 && input.password.length <= 256);
      check(await reauthenticate(req, input.password) === true, "TASK8_PROVIDER_REVIEW_REAUTHENTICATION_FAILED");
      const c = context(await store.mandateContext(req, input.tenantId, input.intentId), input), started = now();
      const client = await resolveClient(c.accountId, c.credentialVersion);
      check(client?.mode === "test" && client.provider === "razorpay" && client.accountId === c.accountId && client.credentialVersion === c.credentialVersion
        && typeof client.fetchSubscription === "function" && typeof client.fetchPlan === "function", "TASK8_PROVIDER_REVIEW_BINDING_REJECTED");
      const sub = await client.fetchSubscription(c.subscriptionId);
      check(now() >= started && now() - started < 30000, "TASK8_PROVIDER_REVIEW_CONTEXT_STALE");
      const plan = await client.fetchPlan(c.providerPlanId);
      check(sub?.id === c.subscriptionId && sub.planId === c.providerPlanId && sub.attemptId === c.intentId && sub.totalCount === c.totalCount && sub.quantity === 1
        && ["created", "authenticated", "active"].includes(sub.status) && plan?.id === c.providerPlanId && plan.amountMinor === c.totalMinor && plan.currency === "INR"
        && plan.interval === c.interval && plan.billingInterval === 1, "TASK8_PROVIDER_REVIEW_ENTITY_MISMATCH");
      const proof = await credentials(c), current = context(await store.mandateContext(req, input.tenantId, input.intentId), input), finished = now();
      check(same(c, current) && finished >= started && finished - started < 30000, "TASK8_PROVIDER_REVIEW_CONTEXT_STALE");
      return Object.freeze({ tenantId: c.tenantId, intentId: c.intentId, contractId: c.contractId, subscriptionId: c.subscriptionId, keyId: proof.keyId,
        planName: c.planName, totalMinor: c.totalMinor, totalCount: c.totalCount, interval: c.interval, checkoutRequired: sub.status === "created",
        expiresAt: new Date(finished + 60000).toISOString(), mode: "test", entitlementsChanged: false, productionActivationApproved: false });
    },
    async acknowledgeMandate(req, input) {
      ready(req); exact(input, ["tenantId", "intentId", "paymentId", "signature"]); check(uuid(input.tenantId) && uuid(input.intentId)
        && typeof input.paymentId === "string" && /^pay_[A-Za-z0-9]{1,80}$/.test(input.paymentId) && typeof input.signature === "string" && /^[a-f0-9]{64}$/.test(input.signature));
      const c = context(await store.mandateContext(req, input.tenantId, input.intentId), input), credential = await credentials(c);
      // The authoritative subscription ID comes from SQL, never the browser.
      const proof = credential.verify({ paymentId: input.paymentId, serverSubscriptionId: c.subscriptionId, signature: input.signature });
      check(object(proof) && proof.paymentId === input.paymentId && proof.subscriptionId === c.subscriptionId
        && typeof proof.signatureDigest === "string" && /^[a-f0-9]{64}$/.test(proof.signatureDigest)
        && typeof proof.verificationDigest === "string" && /^[a-f0-9]{64}$/.test(proof.verificationDigest), "TASK8_PROVIDER_MANDATE_PROOF_REJECTED");
      const r = await store.recordMandate(req, input, proof);
      check(object(r) && uuid(r.receiptId) && r.intentId === input.intentId && r.tenantId === input.tenantId && typeof r.duplicate === "boolean"
        && r.signatureVerified === true && r.entitlementsChanged === false && r.paymentCapturedVerified === false && r.mode === "test" && r.productionActivationApproved === false,
      "TASK8_PROVIDER_REVIEW_STORE_RESULT_INVALID");
      return Object.freeze({ receiptId: r.receiptId, tenantId: input.tenantId, intentId: input.intentId, duplicate: r.duplicate, signatureVerified: true,
        paymentCapturedVerified: false, entitlementsChanged: false, mode: "test", productionActivationApproved: false });
    }
  });
}
module.exports = { createProviderReviewWorkflow };
