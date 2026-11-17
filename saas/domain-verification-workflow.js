"use strict";

const { createDomainVerificationProbe } = require("./domain-verification-probe");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DIGEST = /^[a-f0-9]{64}$/;
const STATES = ["pending", "checking", "verified", "held", "failed", "superseded", "expired"];
const JOB_KEYS = ["domainId", "tenantId", "propertyId", "hostname", "challengeDigest", "revision", "expiresAt"];
const FLAGS = ["ownershipVerified", "publicAddressesVerified", "ingressVerified", "tlsReady", "frontendBuildVerified"];
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const uuid = value => typeof value === "string" && UUID.test(value);
const fail = code => { throw Object.assign(new Error(code), { code }); };
const check = (value, code = "TASK8_DOMAIN_INPUT_INVALID") => { if (!value) fail(code); };
function exact(value, keys) { check(object(value) && Object.keys(value).sort().join(",") === [...keys].sort().join(",")); }
function timestamp(value) { return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(Date.parse(value)).toISOString().replace(".000Z", "Z") === value.replace(".000Z", "Z"); }
function hostname(value) { return typeof value === "string" && value.length <= 253 && value.includes(".")
  && value.split(".").every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))
  && /[a-z]/.test(value.split(".").at(-1)); }
function session(req) { check(req?.authPrincipal?.principal_type === "platform_admin" && uuid(req?.authSession?.session_id)
  && /^[1-9][0-9]{0,18}$/.test(String(req?.authSession?.version)), "TASK8_DOMAIN_SESSION_REQUIRED"); }
function scopePayload(value, reason) {
  exact(value, reason ? ["tenantId", "domainId", "reason"] : ["tenantId", "domainId"]);
  check(uuid(value.tenantId) && uuid(value.domainId));
  if (reason) check(typeof value.reason === "string" && value.reason.trim().length >= 8 && value.reason.length <= 500);
  return Object.freeze({ ...value, tenantId: value.tenantId.toLowerCase(), domainId: value.domainId.toLowerCase() });
}
function jobSnapshot(value) {
  exact(value, JOB_KEYS);
  check(uuid(value.domainId) && uuid(value.tenantId) && typeof value.propertyId === "string"
    && /^[1-9][0-9]{0,18}$/.test(value.propertyId) && BigInt(value.propertyId) <= 9223372036854775807n
    && hostname(value.hostname) && typeof value.challengeDigest === "string" && DIGEST.test(value.challengeDigest)
    && Number.isSafeInteger(value.revision) && value.revision > 0 && timestamp(value.expiresAt), "TASK8_DOMAIN_STORE_RESULT_INVALID");
  return Object.freeze({ ...value, domainId: value.domainId.toLowerCase(), tenantId: value.tenantId.toLowerCase() });
}
function leaseSnapshot(record, jobId) {
  check(object(record) && record.jobId === jobId && record.state === "checking" && uuid(record.fence)
    && hostname(record.expectedIngress) && typeof record.expectedManifestSha256 === "string" && DIGEST.test(record.expectedManifestSha256)
    && Number.isSafeInteger(record.configurationRevision) && record.configurationRevision > 0, "TASK8_DOMAIN_STORE_RESULT_INVALID");
  return Object.freeze({ jobId, fence: record.fence, state: record.state, job: jobSnapshot(record.job),
    expectedIngress: record.expectedIngress, expectedManifestSha256: record.expectedManifestSha256,
    configurationRevision: record.configurationRevision });
}
function sameLease(left, right) {
  return left.jobId === right.jobId && left.fence === right.fence && left.state === right.state
    && left.expectedIngress === right.expectedIngress && left.expectedManifestSha256 === right.expectedManifestSha256
    && left.configurationRevision === right.configurationRevision && JOB_KEYS.every(key => left.job[key] === right.job[key]);
}
function observationSnapshot(record, job) {
  exact(record, ["domainId", "tenantId", "propertyId", "revision", "hostname", ...FLAGS,
    "propertyRoutingVerified", "reasonCode", "observedAt", "validUntil", "publicActivationApproved", "evidenceDigest"]);
  check(["domainId", "tenantId", "propertyId", "revision", "hostname"].every(key => record[key] === job[key])
    && FLAGS.every(key => typeof record[key] === "boolean") && record.propertyRoutingVerified === false
    && (!record.publicAddressesVerified || record.ownershipVerified)
    && (!record.ingressVerified || record.publicAddressesVerified)
    && (!record.tlsReady || record.ingressVerified)
    && (!record.frontendBuildVerified || record.tlsReady)
    && record.publicActivationApproved === false && typeof record.reasonCode === "string"
    && /^TASK8_DOMAIN_PROBE_[A-Z_]{1,80}$/.test(record.reasonCode) && timestamp(record.observedAt) && timestamp(record.validUntil)
    && Date.parse(record.validUntil) <= Date.parse(job.expiresAt) && Date.parse(record.validUntil) <= Date.parse(record.observedAt) + 300000
    && typeof record.evidenceDigest === "string" && DIGEST.test(record.evidenceDigest), "TASK8_DOMAIN_OBSERVATION_INVALID");
  check((record.reasonCode === "TASK8_DOMAIN_PROBE_OBSERVED") === FLAGS.every(key => record[key]), "TASK8_DOMAIN_OBSERVATION_INVALID");
  return Object.freeze({ ...record });
}
function createDomainVerificationWorkflow({ enabled = false, store, createProbe = createDomainVerificationProbe } = {}) {
  check(enabled === true, "TASK8_DOMAIN_WORKFLOW_DISABLED");
  check(store && ["request", "claim", "fencedJob", "finish", "read"].every(key => typeof store[key] === "function")
    && typeof createProbe === "function", "TASK8_DOMAIN_WORKFLOW_UNAVAILABLE");
  return Object.freeze({
    async request(req, input) {
      session(req); exact(input, ["payload", "idempotencyKey"]); const payload = scopePayload(input.payload, true);
      check(typeof input.idempotencyKey === "string" && /^[A-Za-z0-9._:-]{8,120}$/.test(input.idempotencyKey));
      const record = await store.request(req, payload, input.idempotencyKey);
      check(object(record) && uuid(record.jobId) && STATES.includes(record.state) && Number.isSafeInteger(record.revision) && record.revision > 0
        && typeof record.dnsName === "string" && record.dnsName.startsWith("_saas-verify.") && hostname(record.dnsName.slice(13))
        && typeof record.dnsChallenge === "string" && /^saas-verify-[a-f0-9-]{36}$/.test(record.dnsChallenge)
        && timestamp(record.expiresAt) && typeof record.duplicate === "boolean" && record.mode === "test" && record.publicActivationApproved === false,
      "TASK8_DOMAIN_STORE_RESULT_INVALID");
      return Object.freeze({ jobId: record.jobId, state: record.state, revision: record.revision, dnsName: record.dnsName,
        dnsChallenge: record.dnsChallenge, expiresAt: record.expiresAt, duplicate: record.duplicate, mode: "test", publicActivationApproved: false });
    },
    async observe(jobId) {
      check(uuid(jobId)); jobId = jobId.toLowerCase();
      const record = await store.claim(jobId);
      check(object(record) && record.jobId === jobId && STATES.includes(record.state), "TASK8_DOMAIN_STORE_RESULT_INVALID");
      if (!record.fence) return Object.freeze({ jobId, state: record.state, mode: "test", propertyRoutingVerified: false, publicActivationApproved: false });
      const lease = leaseSnapshot(record, jobId);
      const probe = createProbe({ enabled: true, expectedIngress: lease.expectedIngress, expectedManifestSha256: lease.expectedManifestSha256,
        authorizeJob: async job => {
          if (!JOB_KEYS.every(key => job[key] === lease.job[key])) return false;
          const current = leaseSnapshot(await store.fencedJob(jobId, lease.fence), jobId);
          return sameLease(lease, current);
        } });
      check(probe && typeof probe.probe === "function", "TASK8_DOMAIN_WORKFLOW_UNAVAILABLE");
      const observation = observationSnapshot(await probe.probe(lease.job), lease.job);
      // No success is returned before the finishing transaction rechecks the lease
      // and current claim/configuration and commits its immutable evidence.
      try {
        const result = await store.finish(jobId, lease.fence, observation);
        check(object(result) && result.jobId === jobId && STATES.includes(result.state) && uuid(result.evidenceId)
          && typeof result.duplicate === "boolean" && result.propertyRoutingVerified === false && result.publicActivationApproved === false,
        "TASK8_DOMAIN_STORE_RESULT_INVALID");
        return Object.freeze({ jobId, state: result.state, evidenceId: result.evidenceId, duplicate: result.duplicate,
          mode: "test", propertyRoutingVerified: false, publicActivationApproved: false });
      } catch { fail("TASK8_DOMAIN_PERSISTENCE_UNCERTAIN"); }
    },
    async read(req, input) {
      session(req); input = scopePayload(input, false);
      const record = await store.read(req, input);
      check(object(record) && record.domainId === input.domainId && typeof record.state === "string"
        && [...STATES, "not_requested"].includes(record.state) && hostname(record.hostname)
        && Number.isSafeInteger(record.revision) && record.revision >= 0
        && FLAGS.every(key => typeof record[key] === "boolean") && record.propertyRoutingVerified === false
        && record.publicActivationApproved === false && record.mode === "test"
        && (record.jobId === undefined || record.jobId === null || uuid(record.jobId))
        && ["expiresAt", "observedAt", "validUntil"].every(key => record[key] === undefined || record[key] === null || timestamp(record[key]))
        && (record.reasonCode === undefined || record.reasonCode === null || typeof record.reasonCode === "string" && /^TASK8_DOMAIN_[A-Z_]{1,100}$/.test(record.reasonCode)),
      "TASK8_DOMAIN_STORE_RESULT_INVALID");
      return Object.freeze({ domainId: record.domainId, state: record.state, revision: record.revision, hostname: record.hostname,
        ...Object.fromEntries(FLAGS.map(key => [key, record[key]])), propertyRoutingVerified: false, publicActivationApproved: false, mode: "test",
        ...Object.fromEntries(["jobId", "expiresAt", "observedAt", "validUntil", "reasonCode"].filter(key => record[key] !== undefined).map(key => [key, record[key]])) });
    }
  });
}

module.exports = { createDomainVerificationWorkflow };
