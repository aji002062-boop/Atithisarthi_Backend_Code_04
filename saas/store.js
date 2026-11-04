"use strict";

const { withAuthTransaction } = require("../utils/tenant-database");

function createSaasStore(transaction = withAuthTransaction) {
  async function call(sql, params, readOnly = false) {
    return transaction(async client => {
      const result = await client.query(sql, params);
      return result.rows?.[0]?.result ?? null;
    }, { readOnly });
  }
  const identity = req => [req.authSession.session_id, req.authSession.version];
  return Object.freeze({
    execute: (req, command) => call("SELECT saas_control.execute($1::uuid,$2::bigint,$3::text,$4::jsonb,$5::text,$6::text) AS result",
      [...identity(req), command.operation, JSON.stringify(command.payload), command.idempotencyKey || null, command.stepupToken || null]),
    stepup: (req, command) => call("SELECT saas_control.issue_stepup($1::uuid,$2::bigint,$3::text,$4::jsonb) AS result",
      [...identity(req), command.operation, JSON.stringify(command.payload)]),
    registerOwner: (req, input) => call("SELECT saas_control.register_owner($1::uuid,$2::bigint,$3::uuid,$4::bigint,$5::text,$6::text,$7::text,$8::text,$9::text) AS result",
      [...identity(req), input.tenantId, input.propertyId, input.displayName, input.credentialDigest, input.bcryptHash, input.idempotencyKey, input.stepupToken]),
    canUse: (req, capability, operation) => call("SELECT saas_control.can_use($1::uuid,$2::bigint,$3::uuid,$4::bigint,$5::text,$6::text) AS result",
      [...identity(req), req.tenant.id, req.property.id, capability, operation], true)
  });
}

module.exports = { createSaasStore };
