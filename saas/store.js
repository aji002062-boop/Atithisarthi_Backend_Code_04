"use strict";

function createSaasStore(transaction = require("../utils/tenant-database").withAuthTransaction, { providerContractGuardEnabled = false } = {}) {
  if (typeof transaction !== "function" || typeof providerContractGuardEnabled !== "boolean") throw new Error("TASK8_PROVIDER_CONTRACT_GUARD_CONFIGURATION_INVALID");
  async function call(sql, params, readOnly = false) {
    return transaction(async client => {
      const result = await client.query(sql, params);
      return result.rows?.[0]?.result ?? null;
    }, { readOnly });
  }
  const identity = req => [req.authSession.session_id, req.authSession.version];
  const runtime = require("../utils/tenant-database");
  const direct = transaction === runtime.withAuthTransaction;
  function workspaceData({overview, list} = {}) {
    if (!overview || !Array.isArray(list?.tenants)) throw new Error("TASK8_WORKSPACE_UNAVAILABLE");
    return {...overview, tenants:list.tenants};
  }
  return Object.freeze({
    staffAccess: (req,{tenantId,propertyId}) => call("select saas_control.staff_access_panel($1,$2,$3,$4) as result",
      [...identity(req),tenantId,propertyId],true),
    legalBilling:(req,{tenantId,action="read",version=null,details=null})=>call(
      "select saas_control.legal_billing($1,$2,$3,$4,$5,$6::jsonb) as result",
      [...identity(req),tenantId,action,version,details?JSON.stringify(details):null],action==="read"),
    founderDocument:(req,{tenantId,invoiceId})=>call(
      "select saas_control.founder_document($1,$2,$3,$4) || case when $4::uuid is null then '{}'::jsonb else saas_control.gst_document($1,$2,$3,$4) end as result",
      [...identity(req),tenantId,invoiceId||null],true),
    revenue: (req,year) => call("select saas_control.founder_revenue($1,$2,$3) as result",[...identity(req),year],true),
    portfolio: req => call("select saas_control.client_portfolio($1,$2) as result",identity(req),true),
    // Both operations must pass their original SQL session and grant checks.
    // A denied list fails the whole read. Never reuse a prior tenant projection.
    workspace: req => direct ? runtime.readWorkspace(req.authSession).then(workspaceData) : transaction(async client => {
      const result = await client.query(`
        WITH summary AS MATERIALIZED (
          SELECT saas_control.execute($1::uuid,$2::bigint,'overview'::text,'{}'::jsonb,NULL::text,NULL::text) AS value
        )
        SELECT value AS overview,
          saas_control.execute($1::uuid,$2::bigint,'tenants.list'::text,'{}'::jsonb,NULL::text,NULL::text) AS list
        FROM summary`, identity(req));
      return workspaceData(result.rows?.[0]);
    }),
    readScope: direct ? (req, payload) => runtime.readWorkspace(req.authSession, {operation:"workspace.scope", payload}) : null,
    execute: async (req, command) => {
      if (direct && require("./protocol").READ_OPERATIONS.has(command.operation)) {
        const row = await runtime.readWorkspace(req.authSession, command);
        if (row) return row.result ?? null;
      }
      const parameters = [...identity(req), command.operation, JSON.stringify(command.payload), command.idempotencyKey || null, command.stepupToken || null];
      const sql = "SELECT saas_control.execute($1::uuid,$2::bigint,$3::text,$4::jsonb,$5::text,$6::text) AS result";
      if (command.operation==="lifecycle.transition" && command.payload.release?.action==="publish") {
        if (!command.publicationProof) throw Object.assign(new Error("Missing proof"),{code:"TASK8_RELEASE_PENDING"});
        return transaction(async client=>{
          await client.query("SELECT set_config('saas.release_proof',$1,true)",[JSON.stringify(command.publicationProof)]);
          return (await client.query(sql,parameters)).rows?.[0]?.result ?? null;
        },{readOnly:false});
      }
      if (!providerContractGuardEnabled || !["subscriptions.assign", "subscriptions.change", "subscriptions.cancel"].includes(command.operation)) return call(sql, parameters);
      // Keep admission's lifecycle lock until the original canonical RPC commits.
      return transaction(async client => {
        await client.query("SELECT saas_provider_review_test.assert_contract_change($1::uuid,$2::bigint,$3::text,$4::uuid) AS result",
          [...identity(req), command.operation, command.payload.tenantId]);
        return (await client.query(sql, parameters)).rows?.[0]?.result ?? null;
      }, { readOnly: false });
    },
    platformContext: (req, scope, purpose) => transaction(client =>
      require("./platform-site").context(client,req.authSession,scope,purpose),{readOnly:false}),
    commitPlatform: (req, checked) => transaction(client =>
      require("./platform-site").commit(client,req.authSession,checked),{readOnly:false}),
    previewTerms: (req, selection) => transaction(client =>
      require("./term-rehearsal").previewTerms(client,req.authSession,selection,providerContractGuardEnabled)),
    stepup: (req, command) => call("SELECT saas_control.issue_stepup($1::uuid,$2::bigint,$3::text,$4::jsonb) AS result",
      [...identity(req), command.operation, JSON.stringify(command.payload)]),
    issueOwnerRecovery: (req, input, proof) => call("SELECT saas_control.issue_owner_recovery($1,$2,$3,$4,$5,$6) AS result",
      [...identity(req),input.tenantId,input.propertyId,input.recoveryDigest,proof]),
    registerOwner: (req, input) => call("SELECT saas_control.register_owner($1::uuid,$2::bigint,$3::uuid,$4::bigint,$5::text,$6::text,$7::text,$8::text,$9::text) AS result",
      [...identity(req), input.tenantId, input.propertyId, input.displayName, input.credentialDigest, input.bcryptHash, input.idempotencyKey, input.stepupToken]),
    canUse: (req, capability, operation) => call("SELECT saas_control.can_use($1::uuid,$2::bigint,$3::uuid,$4::bigint,$5::text,$6::text) AS result",
      [...identity(req), req.tenant.id, req.property.id, capability, operation], true)
  });
}

module.exports = { createSaasStore };
