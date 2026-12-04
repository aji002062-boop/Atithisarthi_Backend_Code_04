"use strict";
function createProviderReviewStore(transaction) {
  if (typeof transaction !== "function") throw new Error("TASK8_PROVIDER_REVIEW_STORE_REQUIRED");
  const call = (sql, args) => transaction(async client => (await client.query(sql, args)).rows?.[0]?.result ?? null);
  const who = req => [req.authSession.session_id, req.authSession.version];
  return Object.freeze({
    page: (req, input) => call("SELECT saas_provider_review_test.read_page($1::uuid,$2::bigint,$3::jsonb) AS result", [...who(req), JSON.stringify(input)]),
    mandateContext: (req, tenantId, intentId) => call("SELECT saas_provider_review_test.mandate_context($1::uuid,$2::bigint,$3::uuid,$4::uuid) AS result", [...who(req), tenantId, intentId]),
    recordMandate: (req, input, proof) => call("SELECT saas_provider_review_test.record_mandate($1::uuid,$2::bigint,$3::uuid,$4::uuid,$5::jsonb) AS result",
      [...who(req), input.tenantId, input.intentId, JSON.stringify(proof)])
  });
}
module.exports = { createProviderReviewStore };
