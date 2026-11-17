"use strict";

// An explicitly supplied restricted transaction is required. Importing this file
// neither creates a connection nor loads application or provider credentials.
function createProviderTestStore(transaction) {
  if (typeof transaction !== "function") throw new Error("TASK8_PROVIDER_STORE_UNAVAILABLE");
  const call = (statement, parameters) => transaction(async client => {
    const result = await client.query(statement, parameters);
    return result.rows?.[0]?.result ?? null;
  });
  const identity = req => [req.authSession.session_id, req.authSession.version];
  return Object.freeze({
    issueStepup: (req, operation, payload) => call(
      "SELECT saas_billing_test.issue_stepup($1::uuid,$2::bigint,$3::text,$4::jsonb) AS result",
      [...identity(req), operation, JSON.stringify(payload)]),
    admin: (req, command) => call(
      "SELECT saas_billing_test.admin($1::uuid,$2::bigint,$3::text,$4::jsonb,$5::text,$6::text) AS result",
      [...identity(req), command.operation, JSON.stringify(command.payload), command.idempotencyKey, command.stepupToken]),
    dispatchClaim: intentId => call("SELECT saas_billing_test.dispatch_claim($1::uuid) AS result", [intentId]),
    dispatchFinish: (intentId, fence, status, evidence) => call(
      "SELECT saas_billing_test.dispatch_finish($1::uuid,$2::uuid,$3::text,$4::jsonb) AS result",
      [intentId, fence, status, JSON.stringify(evidence)]),
    ingest: (accountId, credentialVersion, event) => call(
      "SELECT saas_billing_test.ingest($1::text,$2::text,$3::text,$4::text,$5::jsonb) AS result",
      [accountId, credentialVersion, event.eventId, event.bodyDigest, JSON.stringify(event)]),
    reconcileClaim: eventId => call("SELECT saas_billing_test.reconcile_claim($1::uuid) AS result", [eventId]),
    reconcileFinish: (eventId, fence, status, evidence) => call(
      "SELECT saas_billing_test.reconcile_finish($1::uuid,$2::uuid,$3::text,$4::jsonb) AS result",
      [eventId, fence, status, JSON.stringify(evidence)])
  });
}

module.exports = { createProviderTestStore };
