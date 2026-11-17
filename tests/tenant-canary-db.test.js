"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createRestrictedRuntimePool, runAuthTransaction } = require("../utils/tenant-database");

const envModule = require.resolve("../config/env");
const fixtureDsn = "postgresql://app_tenant_runtime:fixture-password@canary.invalid/postgres?sslmode=verify-full";

test("restricted pool applies the bundled TLS CA and explicit options without loading application env", async () => {
  const pool = createRestrictedRuntimePool(fixtureDsn, { max: 2, idleTimeoutMillis: 5000, connectionTimeoutMillis: 2000 });
  try {
    assert.equal(pool.options.connectionString, fixtureDsn.replace("?sslmode=verify-full", ""));
    assert.equal(pool.options.ssl.rejectUnauthorized, true);
    assert.match(pool.options.ssl.ca, /-----BEGIN CERTIFICATE-----/);
    assert.equal(pool.options.max, 2);
    assert.equal(pool.options.idleTimeoutMillis, 5000);
    assert.equal(pool.options.connectionTimeoutMillis, 2000);
    assert.equal(pool.totalCount, 0);
    assert.equal(require.cache[envModule], undefined);
  } finally {
    await pool.end();
  }
});

test("explicit timeout uses a role-checked read-only auth transaction without loading application env", async () => {
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push([sql, params]);
      if (sql.includes("FROM pg_roles")) {
        return { rows: [{ rolname: "app_tenant_runtime", rolcanlogin: true, rolsuper: false, rolbypassrls: false }] };
      }
    },
    release() { calls.push(["released", undefined]); }
  };
  const result = await runAuthTransaction({ connect: async () => client }, async () => "fixture", {
    readOnly: true,
    statementTimeoutMs: 1500
  });
  assert.equal(result, "fixture");
  assert.deepEqual(calls, [
    ["BEGIN", undefined],
    ["SET TRANSACTION READ ONLY", undefined],
    ["SELECT rolname, rolcanlogin, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user", undefined],
    ["SELECT set_config('statement_timeout', $1, true)", ["1500ms"]],
    ["COMMIT", undefined],
    ["released", undefined]
  ]);
  assert.equal(require.cache[envModule], undefined);
});
