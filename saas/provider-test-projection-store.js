"use strict";

// Explicit dependency only: no pool, environment, dotenv, provider or server load.
// Each RPC is one transaction, including financial receipt and access projection.
function createProviderTestProjectionStore(transaction) {
  if (typeof transaction !== "function") throw new Error("TASK8_PROVIDER_PROJECTION_STORE_UNAVAILABLE");
  const call = (statement, parameters) => transaction(async client => {
    const result = await client.query(statement, parameters);
    return result.rows?.[0]?.result ?? null;
  });
  const identity = req => [req.authSession.session_id, req.authSession.version];
  return Object.freeze({
    issueScheduleStepup: (req, payload) => call(
      "SELECT saas_billing_projection_test.issue_schedule_stepup($1::uuid,$2::bigint,$3::jsonb) AS result",
      [...identity(req), JSON.stringify(payload)]),
    approveSchedule: (req, command) => call(
      "SELECT saas_billing_projection_test.approve_schedule($1::uuid,$2::bigint,$3::jsonb,$4::text,$5::text) AS result",
      [...identity(req), JSON.stringify(command.payload), command.idempotencyKey, command.stepupToken]),
    reconcileAndProject: (eventId, fence, evidence) => call(
      "SELECT saas_billing_projection_test.reconcile_and_project($1::uuid,$2::uuid,$3::jsonb) AS result",
      [eventId, fence, JSON.stringify(evidence)]),
    readProjection: (req, tenantId) => call(
      "SELECT saas_billing_projection_test.read_projection($1::uuid,$2::bigint,$3::uuid) AS result",
      [...identity(req), tenantId])
  });
}

module.exports = { createProviderTestProjectionStore };
