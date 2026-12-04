"use strict";
const { verifyProviderBootstrapAccountProof } = require("./provider-bootstrap-proof");
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i, DIGEST = /^[a-f0-9]{64}$/;
const fail = code => { throw Object.assign(new Error(code), { code }); };
const check = (ok, code = "TASK8_PROVIDER_BOOTSTRAP_INPUT_INVALID") => { if (!ok) fail(code); };
const object = v => v !== null && typeof v === "object" && !Array.isArray(v);
const exact = (v, fields) => check(object(v) && Object.keys(v).sort().join(",") === [...fields].sort().join(","));
const timestamp = v => typeof v === "string" && Number.isFinite(Date.parse(v));
const ops = ["plan.create", "plan.import", "plan.resolve"];
function identity(req) { check(req?.authPrincipal?.principal_type === "platform_admin" && UUID.test(req?.authSession?.session_id)
  && /^[1-9][0-9]{0,18}$/.test(String(req?.authSession?.version)) && BigInt(req.authSession.version) <= 9223372036854775807n, "TASK8_PROVIDER_BOOTSTRAP_SESSION_REQUIRED"); }
function payload(operation, p) {
  check(ops.includes(operation));
  exact(p, ["tenantId", "planVersionId", "totalCount", "accountId", "credentialVersion", "accountProofRef", "reason",
    ...(operation !== "plan.create" ? ["providerPlanId"] : []), ...(operation === "plan.resolve" ? ["unknownRequestId"] : [])]);
  check(UUID.test(p.tenantId) && UUID.test(p.planVersionId) && Number.isSafeInteger(p.totalCount) && p.totalCount >= 1 && p.totalCount <= 1000
    && typeof p.accountId === "string" && /^acc_[A-Za-z0-9]{1,80}$/.test(p.accountId) && typeof p.credentialVersion === "string" && /^[A-Za-z0-9._-]{1,60}$/.test(p.credentialVersion)
    && typeof p.accountProofRef === "string" && /^[A-Za-z0-9._:-]{8,120}$/.test(p.accountProofRef) && typeof p.reason === "string" && p.reason.trim().length >= 8 && p.reason.length <= 500
    && (operation === "plan.create" || typeof p.providerPlanId === "string" && /^plan_[A-Za-z0-9]{1,80}$/.test(p.providerPlanId))
    && (operation !== "plan.resolve" || UUID.test(p.unknownRequestId)));
}
function receipt(r, requestId) {
  check(object(r) && UUID.test(r.requestId) && (!requestId || r.requestId === requestId) && ["ready", "working", "bound", "unknown", "rejected", "resolved"].includes(r.state)
    && (r.bindingId === null || UUID.test(r.bindingId)) && (r.planMappingId === null || UUID.test(r.planMappingId))
    && (r.providerPlanId === null || /^plan_[A-Za-z0-9]{1,80}$/.test(r.providerPlanId)) && typeof r.duplicate === "boolean"
    && r.mode === "test" && r.productionActivation === false && r.fundsMoved === false && r.entitlementsChanged === false && r.bindingEnabled === false,
  "TASK8_PROVIDER_BOOTSTRAP_STORE_RESULT_INVALID");
  return Object.freeze({ requestId: r.requestId, state: r.state, bindingId: r.bindingId, planMappingId: r.planMappingId,
    providerPlanId: r.providerPlanId, duplicate: r.duplicate, bindingEnabled: false, mode: "test", fundsMoved: false, entitlementsChanged: false, productionActivation: false });
}
function match(plan, c) { check(object(plan) && plan.entity === "plan" && typeof plan.id === "string" && /^plan_[A-Za-z0-9]{1,80}$/.test(plan.id)
  && (!c.providerPlanId || plan.id === c.providerPlanId) && plan.name === c.name && plan.amountMinor === c.amountMinor && plan.currency === "INR"
  && plan.interval === c.billingInterval && plan.billingInterval === 1, "TASK8_PROVIDER_BOOTSTRAP_PLAN_MISMATCH"); }
function sameProof(a, b) { return ["accountId", "credentialVersion", "eventId", "eventType", "createdAt", "bodyDigest"].every(k => a?.[k] === b?.[k]); }
function createProviderBootstrapWorkflow({ enabled = false, store, resolveClient, reauthenticate, resolveAccountProof, now = Date.now } = {}) {
  check(typeof enabled === "boolean" && typeof now === "function", "TASK8_PROVIDER_BOOTSTRAP_CONFIGURATION_INVALID");
  if (enabled) check(["issueStepup", "prepare", "claim", "finish", "readRequest", "discover"].every(k => typeof store?.[k] === "function")
    && [resolveClient, reauthenticate, resolveAccountProof].every(f => typeof f === "function"), "TASK8_PROVIDER_BOOTSTRAP_DEPENDENCIES_REQUIRED");
  const ready = () => check(enabled, "TASK8_PROVIDER_BOOTSTRAP_DISABLED");
  const accountProof = async p => verifyProviderBootstrapAccountProof(await resolveAccountProof(p.accountId, p.credentialVersion, p.accountProofRef), { accountId: p.accountId, credentialVersion: p.credentialVersion, now: now() });
  return Object.freeze({
    async issueStepup(req, input) {
      ready(); identity(req); exact(input, ["operation", "payload", "password"]); payload(input.operation, input.payload);
      check(typeof input.password === "string" && input.password.length >= 8 && input.password.length <= 256);
      check(await reauthenticate(req, input.password) === true, "TASK8_PROVIDER_BOOTSTRAP_REAUTHENTICATION_FAILED");
      const r = await store.issueStepup(req, input.operation, input.payload);
      check(object(r) && DIGEST.test(r.token) && timestamp(r.expiresAt), "TASK8_PROVIDER_BOOTSTRAP_STORE_RESULT_INVALID");
      return Object.freeze({ token: r.token, expiresAt: r.expiresAt });
    },
    async prepare(req, input) {
      ready(); identity(req); exact(input, ["operation", "payload", "idempotencyKey", "stepupToken"]); payload(input.operation, input.payload);
      check(typeof input.idempotencyKey === "string" && /^[A-Za-z0-9._:-]{8,120}$/.test(input.idempotencyKey) && DIGEST.test(input.stepupToken));
      return receipt(await store.prepare(req, input, await accountProof(input.payload)));
    },
    async execute(requestId) {
      ready(); check(UUID.test(requestId)); const c = await store.claim(requestId);
      if (!c?.fence) return receipt(c, requestId);
      check(c.requestId === requestId && c.state === "working" && UUID.test(c.fence) && ops.includes(c.operation) && object(c.payload)
        && timestamp(c.leaseUntil) && Date.parse(c.leaseUntil) > now() && Date.parse(c.leaseUntil) <= now() + 61000
        && typeof c.name === "string" && c.name.length >= 2 && c.name.length <= 120 && Number.isSafeInteger(c.amountMinor) && c.amountMinor >= 100 && c.amountMinor <= 4294967295
        && ["month", "year"].includes(c.billingInterval) && object(c.accountProof), "TASK8_PROVIDER_BOOTSTRAP_CLAIM_INVALID");
      payload(c.operation, c.payload);
      let attempted = false, observation, state = "rejected";
      try {
        const proof = await accountProof(c.payload); check(sameProof(proof, c.accountProof), "TASK8_PROVIDER_BOOTSTRAP_ACCOUNT_PROOF_INVALID");
        const client = await resolveClient(c.payload.accountId, c.payload.credentialVersion);
        check(client?.provider === "razorpay" && client.mode === "test" && client.accountId === c.payload.accountId && client.credentialVersion === c.payload.credentialVersion
          && typeof client.fetchPlan === "function" && (c.operation !== "plan.create" || typeof client.createPlan === "function"), "TASK8_PROVIDER_BOOTSTRAP_CLIENT_MISMATCH");
        let providerPlanId = c.payload.providerPlanId;
        check(now() < Date.parse(c.leaseUntil), "TASK8_PROVIDER_BOOTSTRAP_LEASE_EXPIRED");
        if (c.operation === "plan.create") {
          attempted = true; const created = await client.createPlan({ name: c.name, amountMinor: c.amountMinor, interval: c.billingInterval }); match(created, c); providerPlanId = created.id;
        }
        check(now() < Date.parse(c.leaseUntil), "TASK8_PROVIDER_BOOTSTRAP_LEASE_EXPIRED");
        const fetched = await client.fetchPlan(providerPlanId); match(fetched, { ...c, providerPlanId });
        check(now() < Date.parse(c.leaseUntil), "TASK8_PROVIDER_BOOTSTRAP_LEASE_EXPIRED");
        observation = { accountProof: proof, observedAt: new Date(now()).toISOString(), accountId: c.payload.accountId, credentialVersion: c.payload.credentialVersion,
          plan: Object.fromEntries(["id", "entity", "name", "amountMinor", "currency", "interval", "billingInterval"].map(k => [k, fetched[k]])) }; state = "bound";
      } catch { state = attempted ? "unknown" : "rejected"; observation = { code: attempted ? "TASK8_PROVIDER_BOOTSTRAP_CREATE_UNKNOWN" : "TASK8_PROVIDER_BOOTSTRAP_PRECHECK_REJECTED" }; }
      let result; try { result = await store.finish(requestId, c.fence, state, observation); } catch { fail("TASK8_PROVIDER_BOOTSTRAP_PERSISTENCE_UNCERTAIN"); }
      return receipt(result, requestId);
    },
    async readRequest(req, input) { ready(); identity(req); exact(input, ["tenantId", "requestId"]); check(UUID.test(input.tenantId) && UUID.test(input.requestId)); return receipt(await store.readRequest(req, input.tenantId, input.requestId), input.requestId); },
    async discover(limit = 5) { ready(); check(Number.isSafeInteger(limit) && limit >= 1 && limit <= 10); const rows = await store.discover(limit); check(Array.isArray(rows) && rows.length <= limit && rows.every(UUID.test.bind(UUID)) && new Set(rows).size === rows.length, "TASK8_PROVIDER_BOOTSTRAP_STORE_RESULT_INVALID"); return Object.freeze([...rows]); }
  });
}
module.exports = { createProviderBootstrapWorkflow };
