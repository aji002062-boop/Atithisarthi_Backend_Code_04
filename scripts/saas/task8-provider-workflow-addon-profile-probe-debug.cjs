"use strict";

// Runs the exact rollback-only profile probe through node-postgres so PostgreSQL's
// SQLSTATE, statement position and PL/pgSQL context can be captured when Supabase
// SQL Editor displays only the one-line message. The connection URL is never logged.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { Client } = require("pg");

const PROJECT_REF = "bshkrtyrykaxaypzntzv";
const EXPECTED_PROBE_SHA256 = "9680a689d9665e2bea85b7005359d3630b75532102488f818c55ec1fdbe82cd5";
const PROBE_FILE = path.join(__dirname, "task8-provider-workflow-addon-profile-probe-v1.sql");
const SCHEMAS = [
  "saas_provider_bootstrap_test",
  "saas_provider_dispatch_test",
  "saas_provider_review_test"
];

function stop(code, extra = {}) {
  process.stdout.write(JSON.stringify({
    check: "TASK8_PROVIDER_WORKFLOW_ADDON_PROFILE_PROBE_DEBUG_V1",
    result: "STOP",
    code,
    ...extra
  }) + "\n");
  process.exitCode = 1;
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function safeError(error) {
  return {
    sqlstate: error?.code || null,
    message: error?.message || "DATABASE_REQUEST_FAILED",
    detail: error?.detail || null,
    hint: error?.hint || null,
    position: error?.position || null,
    context: error?.where || error?.context || null,
    routine: error?.routine || null
  };
}

async function main() {
  const connectionString = process.env.TASK8_PROFILE_PROBE_DATABASE_URL;
  if (!connectionString) return stop("TASK8_PROFILE_PROBE_DATABASE_URL_REQUIRED");

  let parsed;
  try {
    parsed = new URL(connectionString);
  } catch {
    return stop("DATABASE_URL_INVALID");
  }

  const targetBound = parsed.hostname.toLowerCase().includes(PROJECT_REF)
    || decodeURIComponent(parsed.username).toLowerCase().includes(PROJECT_REF);
  const sslMode = (parsed.searchParams.get("sslmode") || "").toLowerCase();
  if (!targetBound || !["require", "verify-ca", "verify-full"].includes(sslMode)
      || !["postgres:", "postgresql:"].includes(parsed.protocol)) {
    return stop("DATABASE_URL_TARGET_OR_TLS_NOT_BOUND", {
      expectedProjectRef: PROJECT_REF,
      projectRefMatched: targetBound,
      sslModePresent: ["require", "verify-ca", "verify-full"].includes(sslMode)
    });
  }

  const sql = fs.readFileSync(PROBE_FILE, "utf8");
  const actualProbeSha256 = sha256(sql);
  if (actualProbeSha256 !== EXPECTED_PROBE_SHA256) {
    return stop("PROFILE_PROBE_SOURCE_HASH_MISMATCH", { actualProbeSha256 });
  }
  if (!/^\s*--[\s\S]*?\bbegin isolation level read committed;/i.test(sql)
      || !/\brollback;\s*$/i.test(sql)
      || /^\s*commit\s*;/im.test(sql)) {
    return stop("PROFILE_PROBE_TRANSACTION_BOUNDARY_INVALID", { actualProbeSha256 });
  }

  const client = new Client({ connectionString, application_name: "task8-profile-probe-debug", connectionTimeoutMillis: 15000 });
  let rollbackAttempted = false;
  let rollbackSucceeded = false;
  let connected = false;
  try {
    await client.connect();
    connected = true;
    await client.query("BEGIN READ ONLY");
    const identityResult = await client.query(`
      select current_database() as database, current_user as operator, session_user as session_role,
        current_setting('server_version_num')::integer / 10000 as server_major,
        current_setting('transaction_read_only') as transaction_read_only,
        to_regnamespace('saas_provider_bootstrap_test') is not null as bootstrap_present,
        to_regnamespace('saas_provider_dispatch_test') is not null as dispatch_present,
        to_regnamespace('saas_provider_review_test') is not null as review_present
    `);
    await client.query("ROLLBACK");
    const identity = identityResult.rows[0];
    const namespacesAbsent = !identity.bootstrap_present && !identity.dispatch_present && !identity.review_present;
    if (identity.database !== "postgres" || identity.operator !== "postgres" || identity.session_role !== "postgres"
        || identity.server_major !== 17 || identity.transaction_read_only !== "on" || !namespacesAbsent) {
      return stop("TARGET_READONLY_GUARD_FAILED", {
        database: identity.database,
        operator: identity.operator,
        sessionRole: identity.session_role,
        serverMajor: identity.server_major,
        transactionReadOnly: identity.transaction_read_only,
        namespacesAbsent,
        providerApiCalled: false,
        productionActivation: false
      });
    }

    try {
      const results = await client.query(sql);
      const resultSets = Array.isArray(results) ? results : [results];
      const receipt = resultSets.flatMap(result => result?.rows || [])
        .find(row => row && row.task8_result)?.task8_result;
      const fingerprints = receipt?.fingerprints;
      const validFingerprints = fingerprints
        && Object.keys(fingerprints).sort().join(",") === "bootstrap,dispatch,review"
        && Object.values(fingerprints).every(value => typeof value === "string" && /^[a-f0-9]{32}$/.test(value));
      if (!receipt || receipt.check !== "TASK8_PROVIDER_WORKFLOW_ADDON_PROFILE_PROBE_V1"
          || receipt.result !== "PASS" || receipt.providerApiCalled !== false
          || receipt.productionActivation !== false || !validFingerprints) {
        rollbackAttempted = true;
        try {
          await client.query("ROLLBACK");
          rollbackSucceeded = true;
        } catch {
          rollbackSucceeded = false;
        }
        return stop("PROFILE_PROBE_RESULT_MISSING_OR_INVALID", {
          identity,
          rollbackAttempted,
          rollbackSucceeded,
          providerApiCalled: false,
          productionActivation: false
        });
      }
      process.stdout.write(JSON.stringify(receipt) + "\n");
    } catch (error) {
      rollbackAttempted = true;
      try {
        await client.query("ROLLBACK");
        rollbackSucceeded = true;
      } catch {
        rollbackSucceeded = false;
      }
      stop("PROFILE_PROBE_SQL_ERROR", {
        identity,
        error: safeError(error),
        rollbackAttempted,
        rollbackSucceeded,
        providerApiCalled: false,
        productionActivation: false
      });
    }
  } catch (error) {
    if (connected) {
      rollbackAttempted = true;
      try {
        await client.query("ROLLBACK");
        rollbackSucceeded = true;
      } catch {
        rollbackSucceeded = false;
      }
    }
    stop("DIAGNOSTIC_CONNECTION_OR_GUARD_ERROR", {
      error: safeError(error),
      rollbackAttempted,
      rollbackSucceeded
    });
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch(error => stop("DIAGNOSTIC_RUNNER_FAILED", { error: safeError(error) }));
