"use strict";

// One explicitly injected restricted transaction per RPC. No pool or dotenv load.
function createDomainVerificationStore(transaction) {
  if (typeof transaction !== "function") throw new Error("TASK8_DOMAIN_STORE_UNAVAILABLE");
  const call = (sql, params) => transaction(async client => (await client.query(sql, params)).rows?.[0]?.result ?? null);
  const identity = req => [req.authSession.session_id, req.authSession.version];
  return Object.freeze({
    request: (req, payload, key) => call("SELECT saas_domains_test.request($1::uuid,$2::bigint,$3::jsonb,$4::text) AS result",
      [...identity(req), JSON.stringify(payload), key]),
    claim: jobId => call("SELECT saas_domains_test.claim($1::uuid) AS result", [jobId]),
    fencedJob: (jobId, fence) => call("SELECT saas_domains_test.fenced_job($1::uuid,$2::uuid) AS result", [jobId, fence]),
    finish: (jobId, fence, observation) => call("SELECT saas_domains_test.finish($1::uuid,$2::uuid,$3::jsonb) AS result",
      [jobId, fence, JSON.stringify(observation)]),
    read: (req, payload) => call("SELECT saas_domains_test.read($1::uuid,$2::bigint,$3::jsonb) AS result",
      [...identity(req), JSON.stringify(payload)])
  });
}

module.exports = { createDomainVerificationStore };
