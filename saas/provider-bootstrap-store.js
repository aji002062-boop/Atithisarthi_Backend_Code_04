"use strict";
function createProviderBootstrapStore(transaction) {
  if (typeof transaction !== "function") throw new Error("TASK8_PROVIDER_BOOTSTRAP_STORE_REQUIRED");
  const call = (sql, args) => transaction(async client => (await client.query(sql, args)).rows?.[0]?.result ?? null);
  const who = req => [req.authSession.session_id, req.authSession.version];
  return Object.freeze({
    issueStepup: (req, operation, payload) => call("SELECT saas_provider_bootstrap_test.issue_stepup($1::uuid,$2::bigint,$3,$4::jsonb) AS result", [...who(req), operation, JSON.stringify(payload)]),
    prepare: (req, input, proof) => call("SELECT saas_provider_bootstrap_test.prepare($1::uuid,$2::bigint,$3,$4::jsonb,$5,$6,$7::jsonb) AS result", [...who(req), input.operation, JSON.stringify(input.payload), input.idempotencyKey, input.stepupToken, JSON.stringify(proof)]),
    claim: requestId => call("SELECT saas_provider_bootstrap_test.claim($1::uuid) AS result", [requestId]),
    finish: (requestId, fence, state, observation) => call("SELECT saas_provider_bootstrap_test.finish($1::uuid,$2::uuid,$3,$4::jsonb) AS result", [requestId, fence, state, JSON.stringify(observation)]),
    readRequest: (req, tenantId, requestId) => call("SELECT saas_provider_bootstrap_test.read_request($1::uuid,$2::bigint,$3::uuid,$4::uuid) AS result", [...who(req), tenantId, requestId]),
    discover: limit => call("SELECT saas_provider_bootstrap_test.discover($1::integer) AS result", [limit])
  });
}
module.exports = { createProviderBootstrapStore };
