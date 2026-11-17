const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");
const logger = require("./logger");
const { metrics } = require("./operational-metrics");

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const TENANT_DB_CA_PATH = path.resolve(
  __dirname,
  "../certs/prod-ca-2021.crt"
);

let tenantPool;
let tenantDbCa;

function createConfigError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function getTenantDbCa() {
  if (tenantDbCa) {
    return tenantDbCa;
  }

  try {
    tenantDbCa = fs.readFileSync(TENANT_DB_CA_PATH, "utf8");
    return tenantDbCa;
  } catch (error) {
    const configError = createConfigError(
      "TENANT_DATABASE_CA_MISSING",
      `Tenant database CA certificate could not be loaded: ${TENANT_DB_CA_PATH}`
    );

    configError.cause = error;
    throw configError;
  }
}

function normalizePositiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function getStatementTimeoutMs(value) {
  return normalizePositiveInteger(value, null) ?? normalizePositiveInteger(
    require("../config/env").env.tenantDatabaseStatementTimeoutMs,
    15000
  );
}

function normalizeTenantContext(context = {}) {
  const tenantId = String(context.tenantId || "")
    .trim()
    .toLowerCase();

  const rawPropertyId = String(context.propertyId || "").trim();

  if (!UUID_PATTERN.test(tenantId)) {
    throw createConfigError(
      "TENANT_CONTEXT_INVALID",
      "A valid canonical tenant ID is required"
    );
  }

  if (!/^[1-9][0-9]*$/.test(rawPropertyId)) {
    throw createConfigError(
      "TENANT_CONTEXT_INVALID",
      "A valid canonical property ID is required"
    );
  }

  return {
    tenantId,
    propertyId: BigInt(rawPropertyId).toString()
  };
}

function createRestrictedRuntimePool(connectionString, options = {}) {
  const databaseUrl = new URL(connectionString);

  // node-postgres can override the explicit TLS config from the URL. Callers
  // validate their DSN and provide sslmode=verify-full; apply that mode here
  // with the bundled CA instead of passing the sslmode query parameter.
  databaseUrl.searchParams.delete("sslmode");

  const pool = new Pool({
    connectionString: databaseUrl.toString(),
    ssl: { ca: getTenantDbCa(), rejectUnauthorized: true },
    max: normalizePositiveInteger(options.max, 10),
    idleTimeoutMillis: normalizePositiveInteger(options.idleTimeoutMillis, 30000),
    connectionTimeoutMillis: normalizePositiveInteger(options.connectionTimeoutMillis, 10000),
    allowExitOnIdle: options.allowExitOnIdle === true
  });

  pool.on("error", (error) => {
    logger.error("Tenant database pool error", {
      code: error?.code || "UNKNOWN",
      message: error?.message || "Unknown pool error"
    });
  });

  return pool;
}

function getTenantPool() {
  const { env } = require("../config/env");
  if (!env.tenantRuntimeEnabled) {
    throw createConfigError(
      "TENANT_RUNTIME_DISABLED",
      "Restricted tenant database runtime is disabled"
    );
  }

  if (!String(env.tenantDatabaseUrl || "").trim()) {
    throw createConfigError(
      "TENANT_DATABASE_URL_MISSING",
      "Restricted tenant database URL is not configured"
    );
  }

  if (!tenantPool) {
    tenantPool = createRestrictedRuntimePool(env.tenantDatabaseUrl, {
      max: env.tenantDatabasePoolMax,
      idleTimeoutMillis: env.tenantDatabaseIdleTimeoutMs,
      connectionTimeoutMillis: env.tenantDatabaseConnectionTimeoutMs,
      allowExitOnIdle: env.isDevelopment
    });
  }

  return tenantPool;
}

async function runTenantTransaction(
  pool,
  context,
  work,
  options = {}
) {
  if (!pool || typeof pool.connect !== "function") {
    throw createConfigError(
      "TENANT_DATABASE_POOL_INVALID",
      "A PostgreSQL pool is required"
    );
  }

  if (typeof work !== "function") {
    throw createConfigError(
      "TENANT_DATABASE_WORK_INVALID",
      "Tenant transaction work callback is required"
    );
  }

  const scope = normalizeTenantContext(context);

  const statementTimeoutMs = getStatementTimeoutMs(options.statementTimeoutMs);

  const startedAt = process.hrtime.bigint();
  let client;
  try { client = await pool.connect(); }
  catch (error) {
    metrics.database({ code: error?.code || "UNKNOWN", durationMs: Number(process.hrtime.bigint() - startedAt) / 1e6 });
    throw error;
  }
  let transactionStarted = false;

  try {
    await client.query("BEGIN");
    transactionStarted = true;

    if (options.readOnly === true) {
      await client.query("SET TRANSACTION READ ONLY");
    }

    const identityResult = await client.query(
      "SELECT rolname, rolcanlogin, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user"
    );

    const identity =
      identityResult.rows &&
      identityResult.rows[0];

    if (
      !identity ||
      identity.rolname !== "app_tenant_runtime" ||
      identity.rolcanlogin !== true ||
      identity.rolsuper !== false ||
      identity.rolbypassrls !== false
    ) {
      throw createConfigError(
        "TENANT_DATABASE_ROLE_UNSAFE",
        "Tenant database connection is not using the restricted runtime role"
      );
    }

    await client.query(
      "SELECT set_config('statement_timeout', $1, true)",
      [`${statementTimeoutMs}ms`]
    );

    await client.query(
      "SELECT set_config('app.tenant_id', $1, true), set_config('app.property_id', $2, true)",
      [
        scope.tenantId,
        scope.propertyId
      ]
    );

    const result = await work(
      client,
      Object.freeze({
        ...scope
      })
    );

    await client.query("COMMIT");

    metrics.database({ durationMs: Number(process.hrtime.bigint() - startedAt) / 1e6 });

    return result;
  } catch (error) {
    metrics.database({ code: error?.code || "UNKNOWN", durationMs: Number(process.hrtime.bigint() - startedAt) / 1e6 });
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        logger.error(
          "Tenant database rollback failed",
          {
            code:
              rollbackError &&
              rollbackError.code
                ? rollbackError.code
                : "UNKNOWN",
            message:
              rollbackError &&
              rollbackError.message
                ? rollbackError.message
                : "Unknown rollback error"
          }
        );
      }
    }

    throw error;
  } finally {
    client.release();
  }
}

async function verifyRestrictedRuntimeRole(client) {
  const identityResult = await client.query(
    "SELECT rolname, rolcanlogin, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user"
  );
  const identity = identityResult.rows && identityResult.rows[0];

  if (
    !identity ||
    identity.rolname !== "app_tenant_runtime" ||
    identity.rolcanlogin !== true ||
    identity.rolsuper !== false ||
    identity.rolbypassrls !== false
  ) {
    throw createConfigError(
      "TENANT_DATABASE_ROLE_UNSAFE",
      "Tenant database connection is not using the restricted runtime role"
    );
  }
}

async function runAuthTransaction(pool, work, options = {}) {
  if (!pool || typeof pool.connect !== "function") {
    throw createConfigError(
      "TENANT_DATABASE_POOL_INVALID",
      "A PostgreSQL pool is required"
    );
  }
  if (typeof work !== "function") {
    throw createConfigError(
      "TENANT_DATABASE_WORK_INVALID",
      "Authentication transaction work callback is required"
    );
  }

  const statementTimeoutMs = getStatementTimeoutMs(options.statementTimeoutMs);
  const startedAt = process.hrtime.bigint();
  let client;
  try { client = await pool.connect(); }
  catch (error) {
    metrics.database({ code: error?.code || "UNKNOWN", durationMs: Number(process.hrtime.bigint() - startedAt) / 1e6 });
    throw error;
  }
  let transactionStarted = false;

  try {
    await client.query("BEGIN");
    transactionStarted = true;
    if (options.readOnly === true) await client.query("SET TRANSACTION READ ONLY");
    await verifyRestrictedRuntimeRole(client);
    await client.query(
      "SELECT set_config('statement_timeout', $1, true)",
      [`${statementTimeoutMs}ms`]
    );
    const result = await work(client);
    await client.query("COMMIT");
    metrics.database({ durationMs: Number(process.hrtime.bigint() - startedAt) / 1e6 });
    return result;
  } catch (error) {
    metrics.database({ code: error?.code || "UNKNOWN", durationMs: Number(process.hrtime.bigint() - startedAt) / 1e6 });
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        logger.error("Authentication database rollback failed", {
          code: rollbackError?.code || "UNKNOWN",
          message: rollbackError?.message || "Unknown rollback error"
        });
      }
    }
    throw error;
  } finally {
    client.release();
  }
}

async function withAuthTransaction(work, options = {}) {
  return runAuthTransaction(getTenantPool(), work, options);
}

async function withTenantTransaction(
  context,
  work,
  options = {}
) {
  return runTenantTransaction(
    getTenantPool(),
    context,
    work,
    options
  );
}

async function closeTenantPool() {
  if (!tenantPool) {
    return;
  }

  const pool = tenantPool;
  tenantPool = undefined;

  await pool.end();
}

function getTenantPoolDiagnostics() {
  if (!tenantPool) return { initialized: false };
  return { initialized: true, total: tenantPool.totalCount, idle: tenantPool.idleCount,
    waiting: tenantPool.waitingCount, maximum: tenantPool.options.max };
}

module.exports = {
  closeTenantPool,
  createRestrictedRuntimePool,
  getTenantPoolDiagnostics,
  normalizeTenantContext,
  runAuthTransaction,
  runTenantTransaction,
  withAuthTransaction,
  withTenantTransaction
};
