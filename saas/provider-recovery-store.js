"use strict";

// Dependency injection only: no dotenv, pool, application startup or credentials.
// A transaction must resolve only after its SQL commit succeeds.
function createProviderRecoveryStore(transaction) {
  if (typeof transaction !== "function") throw new Error("TASK8_PROVIDER_RECOVERY_STORE_UNAVAILABLE");
  const call = (sql, parameters) => transaction(async client => {
    const result = await client.query(sql, parameters);
    return result.rows?.[0]?.result ?? null;
  });
  const identity = req => [req.authSession.session_id, req.authSession.version];
  return Object.freeze({
    issueStepup: (req, operation, payload) => call(
      "SELECT saas_provider_recovery_test.issue_stepup($1::uuid,$2::bigint,$3::text,$4::jsonb) AS result",
      [...identity(req), operation, JSON.stringify(payload)]),
    prepareUnknown: (req, command) => call(
      "SELECT saas_provider_recovery_test.prepare_unknown($1::uuid,$2::bigint,$3::jsonb,$4::text,$5::text) AS result",
      [...identity(req), JSON.stringify(command.payload), command.idempotencyKey, command.stepupToken]),
    finishUnknown: (req, requestId, fence, observation) => call(
      "SELECT saas_provider_recovery_test.finish_unknown($1::uuid,$2::bigint,$3::uuid,$4::uuid,$5::jsonb) AS result",
      [...identity(req), requestId, fence, JSON.stringify(observation)]),
    disposeHold: (req, command) => call(
      "SELECT saas_provider_recovery_test.dispose_hold($1::uuid,$2::bigint,$3::jsonb,$4::text,$5::text) AS result",
      [...identity(req), JSON.stringify(command.payload), command.idempotencyKey, command.stepupToken]),
    readRequest: (req, tenantId, requestId) => call(
      "SELECT saas_provider_recovery_test.read_request($1::uuid,$2::bigint,$3::uuid,$4::uuid) AS result",
      [...identity(req), tenantId, requestId])
  });
}

module.exports = { createProviderRecoveryStore };
