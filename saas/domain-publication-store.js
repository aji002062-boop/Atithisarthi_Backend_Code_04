"use strict";

// Restricted, commit-awaited transactions only. No environment, pool or transport.
function createDomainPublicationStore(transaction) {
  if (typeof transaction !== "function") throw new Error("TASK8_DOMAIN_PUBLICATION_STORE_UNAVAILABLE");
  const call = (sql, params) => transaction(async client => (await client.query(sql, params)).rows?.[0]?.result ?? null);
  const identity = req => [req.authSession.session_id, req.authSession.version];
  return Object.freeze({
    issueStepup: (req, operation, payload) => call("SELECT saas_domain_publication_test.issue_stepup($1::uuid,$2::bigint,$3::text,$4::jsonb) AS result", [...identity(req), operation, JSON.stringify(payload)]),
    prepare: (req, command) => call("SELECT saas_domain_publication_test.prepare($1::uuid,$2::bigint,$3::text,$4::jsonb,$5::text,$6::text) AS result", [...identity(req), command.operation, JSON.stringify(command.payload), command.idempotencyKey, command.stepupToken]),
    apply: (req, input) => call("SELECT saas_domain_publication_test.apply($1::uuid,$2::bigint,$3::uuid,$4::uuid) AS result", [...identity(req), input.tenantId, input.requestId]),
    read: (req, input) => call("SELECT saas_domain_publication_test.read_request($1::uuid,$2::bigint,$3::uuid,$4::uuid) AS result", [...identity(req), input.tenantId, input.requestId]),
    scopeRevision: (tenantId, propertyId) => call("SELECT saas_domain_publication_test.scope_revision($1::uuid,$2::bigint) AS result", [tenantId, propertyId])
  });
}
module.exports = { createDomainPublicationStore };
