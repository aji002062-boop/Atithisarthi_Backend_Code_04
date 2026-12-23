const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");
const { createReadBatcher } = require("./tenant-read-batch");
const readBatch = createReadBatcher();
const accessBatch = createReadBatcher({delay:12});
const loginBatch = createReadBatcher({delay:8,capacity:4});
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
    min: Math.min(options.min || 0, normalizePositiveInteger(options.max, 10)),
    keepAlive: true,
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

const SHARED_SESSION_LIMIT = 6;
function isSharedSessionPool(dsn) {
  const url = new URL(dsn);
  return url.hostname.endsWith(".pooler.supabase.com") && (url.port || "5432") === "5432";
}

function runtimePoolLimit(dsn, max) {
  const configured = normalizePositiveInteger(max, 10);
  return isSharedSessionPool(dsn) ? Math.min(configured, SHARED_SESSION_LIMIT) : configured;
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
      // Leave headroom for the shared session pool. Queue excess work
      // locally instead of connecting for every request in a burst.
      max: runtimePoolLimit(env.tenantDatabaseUrl, env.tenantDatabasePoolMax),
      // The owner starts the stream, rooms, notifications and orders
      // together. Keep headroom for worker reads, capped at the same max.
      min: env.authSessionIssuanceEnabled ? (isSharedSessionPool(env.tenantDatabaseUrl) ? SHARED_SESSION_LIMIT : 8) : 0,
      idleTimeoutMillis: env.tenantDatabaseIdleTimeoutMs,
      connectionTimeoutMillis: env.tenantDatabaseConnectionTimeoutMs,
      allowExitOnIdle: env.isDevelopment
    });
    tenantPool.sharedSessionPool = isSharedSessionPool(env.tenantDatabaseUrl);
  }

  return tenantPool;
}

// Load relation and policy metadata on the existing startup connections.
// A constant false condition and LIMIT 0 prevent any row access. No
// principal, property, token, or credential is needed to plan these reads.
const staffSchemaWarmup = [
  "hotel_feature_settings", "hotel_staff_access", "orders", "order_rounds",
  "room_bookings", "rooms", "room_maintenance", "room_checkout_receipts",
  "hotel_room_advance_policies", "menu_categories", "menu_items",
  "hotel_ordering_settings", "notification_events", "notification_card_acknowledgements"
].map(name => `SELECT 1 FROM public.${name} WHERE FALSE`).join(" UNION ALL ") + " LIMIT 0";

async function prepareStaffConnection(pool) {
  if (!pool.sharedSessionPool) return pool.query("SELECT 1");
  try {
    return await pool.query(staffSchemaWarmup);
  } catch (error) {
    // An older schema or a more restricted role may lack an optional
    // dashboard module. Retain the original connectivity check in that case.
    if (!["42P01","42501"].includes(error.code)) throw error;
    return pool.query("SELECT 1");
  }
}

// Railway briefly runs both releases. Leave room for the outgoing service,
// then fill the remaining slots. Never wait for warmup on a user request.
async function prepareStaffPool(pool = getTenantPool(), pause = ms => new Promise(resolve => {
  const timer = setTimeout(resolve, ms);
  timer.unref();
})) {
  const minimum = pool.options.min;
  if (!minimum) return;
  let lastFailure;
  for (const delay of [0, 3000, 7000, 12000]) {
    if (delay) await pause(delay);
    if (pool.ending || pool.ended || pool.totalCount >= minimum) return;
    if (pool.waitingCount > 0) continue;
    const target = delay ? minimum : Math.min(3, minimum);
    // Pool.query reuses idle clients first. Reserve those as well, since
    // requesting only the shortfall would keep reusing the same connections.
    const active = pool.totalCount - pool.idleCount;
    const attempts = await Promise.allSettled(Array.from(
      {length: Math.max(0, target - active)}, () => prepareStaffConnection(pool)
    ));
    lastFailure = attempts.find(result => result.status === "rejected")?.reason;
    if (!lastFailure && pool.totalCount >= minimum) return;
  }
  if (lastFailure) {
    // After the outgoing release has had time to stop, keep using the
    // connections that actually opened. A failed prewarm must not cause
    // every later burst to try the unavailable slots again. This changes
    // the local pool only, and only for the lifetime of this process.
    if (pool.sharedSessionPool && ["XX000","53300"].includes(lastFailure.code) &&
        pool.totalCount > 0 && pool.totalCount < minimum) {
      pool.options.max = pool.options.min = pool.totalCount;
      logger.warn("Staff pool limited to available sessions", {maximum:pool.options.max});
      return;
    }
    throw lastFailure;
  }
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
  let discard = false;

  try {
    transactionStarted = true;
    const orderScope = options.readOnly === true || (options.orderSetup === true && options.readOnly === false) ? scope : null;
    await beginRestrictedTransaction(client, options.readOnly, statementTimeoutMs, orderScope);
    if (!orderScope) await client.query(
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
        discard = true;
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
    client.release(discard);
  }
}

// Keep read and order RPC arguments bound. For this setup batch the scope comes
// exclusively from normalizeTenantContext (canonical UUID and decimal ID).
// Check current_user on every transaction before running application work.
// Fixed, read-only staff projections. One simple-protocol batch keeps RLS
// setup, the SELECT and COMMIT together, even with transaction pooling.
// SQL comes from the server's query constants only. Positional values are
// limited to canonical identifiers, dates, limits and fixed source codes.
function staffSnapshotSql(scope, slug, select, values, timeout) {
  const {tenantId, propertyId} = normalizeTenantContext(scope);
  const {normalizePropertySlug} = require("./tenant-request-context");
  if (normalizePropertySlug(slug) !== slug || scope.propertySlug !== slug ||
      !Number.isSafeInteger(timeout) || timeout < 1 ||
      !/^\s*(SELECT|WITH)\s/i.test(select) || select.includes(";")) {
    throw createConfigError("STAFF_SNAPSHOT_INVALID", "Invalid staff read scope");
  }
  function literal(value) {
    if (Array.isArray(value)) return `ARRAY[${value.map(literal).join(",")}]`;
    if (typeof value === "string" && /^[a-zA-Z0-9_:.\-]{1,120}$/.test(value)) return `'${value}'`;
    if (Number.isSafeInteger(value) && value >= 1 && value <= 300) return String(value);
    throw createConfigError("STAFF_SNAPSHOT_INVALID", "Invalid staff read value");
  }
  const args = [tenantId, propertyId, slug, ...values];
  const statement = select.replace(/\$(\d+)/g, (_, index) => literal(args[Number(index) - 1]));
  return `BEGIN READ ONLY; SET LOCAL statement_timeout = '${timeout}ms';
    DO $guard$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles
        WHERE rolname=current_user AND rolname='app_tenant_runtime'
          AND rolcanlogin AND NOT rolsuper AND NOT rolbypassrls) THEN
        RAISE EXCEPTION 'Unsafe tenant runtime' USING ERRCODE = '42501';
      END IF;
      PERFORM set_config('app.tenant_id','${tenantId}',true),
              set_config('app.property_id','${propertyId}',true);
    END $guard$;
    ${statement}; COMMIT`;
}

async function readStaffSnapshot(scope, slug, select, values = []) {
  const sql = staffSnapshotSql(scope, slug, select, values, getStatementTimeoutMs());
  const started = performance.now();
  try {
    // Only group same-property projections. Even identical reads have
    // separate statements, result objects and transaction-local RLS.
    const results = await readBatch(getTenantPool(),
      `read:${scope.tenantId}:${scope.propertyId}:${slug}`, sql,
      ["BEGIN","SET","DO","SELECT","COMMIT"]);
    if (results[2]?.command !== "DO" || results[3]?.command !== "SELECT" ||
        results[4]?.command !== "COMMIT" || results.length !== 5) {
      throw createConfigError("STAFF_READ_UNVERIFIED", "Staff read did not complete");
    }
    metrics.database({durationMs:performance.now()-started});
    return results[3];
  } catch (error) {
    metrics.database({durationMs:performance.now()-started, code:error.code || "UNKNOWN"});
    throw error;
  }
}

// PostgreSQL runs extended commands before the same Sync in one implicit
// transaction. Queue only this fixed pair. The first command establishes
// transaction-local limits and RLS, the second must independently verify
// scope before invoking the existing atomic RPC. pg resolves on ReadyForQuery
// after commit and rolls back on an error. Never retry an ambiguous write.
class ScopedWriteQuery extends require("pg").Query {
  prepare(connection) {
    // Unnamed portals, no row limit. Only pg's final execute emits Sync.
    connection.parse({name:"", text:`SELECT
      set_config('app.tenant_id',$1::text,true) AS tenant_id,
      set_config('app.property_id',$2::text,true) AS property_id,
      set_config('statement_timeout',$3::text,true), set_config('jit','off',true)
      FROM pg_catalog.pg_roles WHERE rolname=current_user AND rolname='app_tenant_runtime'
        AND rolcanlogin AND NOT rolsuper AND NOT rolbypassrls`});
    connection.bind({statement:"", portal:"", values:this.scopeValues});
    connection.describe({type:"P", name:""});
    connection.execute({portal:"",rows:0});
    super.prepare(connection);
  }
}

class TableOrderQuery extends ScopedWriteQuery {
  constructor(scope, args, timeout) {
    const {tenantId, propertyId} = normalizeTenantContext(scope);
    if (!Number.isSafeInteger(timeout) || timeout < 1 ||
        args?.p_operation_scope !== "staff_table_order_create" ||
        !scope.propertySlug || args.p_order?.hotel_slug !== scope.propertySlug) {
      throw createConfigError("TENANT_CONTEXT_INVALID", "Invalid table order context");
    }
    super({
      text:`SELECT public.task6_create_order_atomic(
                'staff_table_order_create'::text, $1::text, $2::text, $3::jsonb)
              AS task6_create_order_atomic
            FROM pg_catalog.pg_roles
           WHERE rolname=current_user AND rolname='app_tenant_runtime'
             AND rolcanlogin AND NOT rolsuper AND NOT rolbypassrls
             AND current_setting('app.tenant_id',true) = $4::text
             AND current_setting('app.property_id',true) = $5::text
             AND current_setting('statement_timeout')::interval = $6::interval
             AND ($3::jsonb->>'hotel_slug') = $7::text`,
      values:[args.p_idempotency_key, args.p_request_fingerprint, JSON.stringify(args.p_order),
        tenantId, propertyId, timeout+" milliseconds", scope.propertySlug]
    });
    this.scopeValues = [tenantId, propertyId, timeout+"ms"];
  }
}

async function runTableOrder(scope, args, pool = getTenantPool()) {
  return runScopedWrite(new TableOrderQuery(scope, args, getStatementTimeoutMs()),pool);
}

// Staff session creation is the other single, guarded write. The second
// statement checks the role, deadline and scope again before calling the
// existing session function. No token is signed until the final Sync.
async function runScopedLogin(scope, text, values, pool = getTenantPool()) {
  const {tenantId, propertyId} = normalizeTenantContext(scope);
  const timeout = getStatementTimeoutMs();
  if (values.length !== 12 || values[1] !== "hotel_staff" || values[9] !== tenantId ||
      String(values[10]) !== propertyId || !scope.propertySlug || values[11] !== scope.propertySlug ||
      !Number.isSafeInteger(timeout) || timeout < 1 ||
      !text.startsWith("WITH issued AS MATERIALIZED (SELECT public.task4_create_auth_session(") ||
      !text.includes("current_setting('statement_timeout')::interval = $13::interval")) {
    throw createConfigError("TENANT_CONTEXT_INVALID","Invalid staff login context");
  }
  const request = new ScopedWriteQuery({text,values:[...values,timeout+" milliseconds",scope.matchedDigest]});
  request.scopeValues = [tenantId,propertyId,timeout+"ms"];
  return runScopedWrite(request,pool);
}

async function runScopedWrite(request,pool) {
  const started = performance.now();
  try {
    const result = await pool.query(request);
    if (result.length !== 2 || result[0]?.rows?.[0]?.tenant_id !== request.scopeValues[0] ||
        result[0]?.rows?.[0]?.property_id !== request.scopeValues[1] ||
        result[1]?.command !== "SELECT" || result[1]?.rows?.length !== 1) {
      throw createConfigError("TENANT_CONTEXT_INVALID", "Unverified scoped write context");
    }
    metrics.database({durationMs:performance.now()-started});
    return result[1];
  } catch (error) {
    metrics.database({durationMs:performance.now()-started,code:error.code || "UNKNOWN"});
    throw error;
  }
}

async function beginRestrictedTransaction(client, readOnly, timeout, orderScope = null) {
  if (!Number.isSafeInteger(timeout) || timeout < 1) {
    throw createConfigError("TENANT_DATABASE_TIMEOUT_INVALID", "Invalid database deadline");
  }
  const begin = readOnly === true ? "BEGIN READ ONLY" : "BEGIN";
  const context = orderScope ?
    `; SELECT set_config('app.tenant_id','${orderScope.tenantId}',true) AS tenant_id, ` +
    `set_config('app.property_id','${orderScope.propertyId}',true) AS property_id` +
    (readOnly ? "" : ", set_config('jit','off',true) AS jit") : "";
  const results = await client.query(
    `${begin}; SET LOCAL statement_timeout = '${timeout}ms'; ` +
    "SELECT rolname, rolcanlogin, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user" + context
  );
  if (orderScope && (results[3]?.rows?.[0]?.tenant_id !== orderScope.tenantId ||
      results[3]?.rows?.[0]?.property_id !== orderScope.propertyId)) {
    throw createConfigError("TENANT_CONTEXT_INVALID","Tenant scope was not established");
  }
  const identity = results[2]?.rows?.[0];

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
  let discard = false;

  try {
    transactionStarted = true;
    await beginRestrictedTransaction(client, options.readOnly, statementTimeoutMs);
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
        discard = true;
        logger.error("Authentication database rollback failed", {
          code: rollbackError?.code || "UNKNOWN",
          message: rollbackError?.message || "Unknown rollback error"
        });
      }
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

// Project a bounded catalogue with the validated POS decision. No body
// arguments enter the auth SQL. A 65th row signals the route to use the
// separate requested-item query, preserving full menus on larger sites.
function orderInputsSql(bounded = false, fullMenu = false) {
  const where = bounded
    ? "tenant_id = auth.tid::uuid AND property_id = auth.pid::bigint AND hotel_slug = (auth.principal->>'hotel_slug')"
    : "tenant_id = $1::uuid AND property_id = $2::bigint AND hotel_slug = $3";
  const limit = bounded ? "LIMIT 65" : "";
  const requested = bounded || fullMenu ? "" : "AND item_id::text = ANY($4::text[])";
  return `SELECT
    (SELECT to_jsonb(s) FROM public.hotel_ordering_settings s WHERE ${where}) AS settings,
    (SELECT jsonb_build_object('hotel_slug',hotel_slug,'hotel_name',hotel_name,'gst_percent',gst_percent)
       FROM public.hotel_profiles WHERE ${where}) AS hotel,
    (SELECT jsonb_agg(t) FROM (SELECT * FROM public.restaurant_tables WHERE ${where} ${limit}) t) AS tables,
    (SELECT jsonb_agg(c) FROM (SELECT category_key,is_active,staff_enabled
       FROM public.menu_categories WHERE ${where} ${limit}) c) AS categories,
    (SELECT jsonb_agg(i) FROM (SELECT hotel_slug,item_id,name,price,item_type,category
       FROM public.menu_items WHERE ${where} AND is_available AND NOT is_archived ${requested} ${limit}) i) AS menu`;
}

// One PostgreSQL simple-query batch for fresh managed staff access. Only
// canonical signed identifiers and closed server enums are admitted. Body,
// path, query, PIN and bearer data never enter this batch. pg Pool.query
// discards the connection on error, including a failed transaction.
function staffAccessSql(claims, capability, operation, timeout, includeFeatures = false) {
  const {sid, sub, principal_type} = claims;
  if (principal_type !== "hotel_staff" || typeof sid !== "string" || !UUID_PATTERN.test(sid) ||
      typeof sub !== "string" || !/^[1-9][0-9]{0,18}$/.test(sub) ||
      !["pos","pms","qr_ordering","reporting","website","continuity"].includes(capability) ||
      !["read","security","create","configure","complete","refund"].includes(operation) ||
      !Number.isSafeInteger(timeout) || timeout < 1) {
    throw createConfigError("STAFF_ACCESS_CONTEXT_INVALID","Invalid staff access context");
  }
  // Resolve feature flags from this same verified principal only. The CTE
  // establishes transaction-local RLS context before reading the scoped row.
  const scope = includeFeatures ? `, scoped AS MATERIALIZED (
      SELECT principal,
        CASE WHEN principal->>'status'='active' THEN set_config('app.tenant_id',principal->>'tenant_id',true) END AS tid,
        CASE WHEN principal->>'status'='active' THEN set_config('app.property_id',principal->>'property_id',true) END AS pid
      FROM checked
    )` : "";
  const order = includeFeatures === "table-order" && capability === "pos" && operation === "create";
  // The kitchen stream needs both the current POS permission and the
  // subscription continuity decision for this exact event and principal.
  const stream = includeFeatures === "kitchen-event" && capability === "pos" && operation === "read";
  const board = includeFeatures === "active-kitchen" && capability === "pos" && operation === "read";
  const continuity = stream ? `, CASE WHEN principal->>'status'='active' THEN
    saas_control.can_use((principal->>'session_id')::uuid,(principal->>'version')::bigint,
      (principal->>'tenant_id')::uuid,(principal->>'property_id')::bigint,
      'continuity'::text,'read'::text) END AS continuity` : "";
  const dashboard = operation === "read" && includeFeatures && typeof includeFeatures === "object"
    ? require("./staff-dashboard-read").dashboardSql(includeFeatures, capability, true) : null;
  // Role comes from this transaction's validated session. Do not infer
  // receipt access from a query parameter, scheduling hint or JWT.
  // One JSON value avoids escaping each row as a PostgreSQL array
  // element and parsing every nested value again on the event loop.
  const rowsFor = select => `(SELECT coalesce(json_agg(t), '[]'::json) FROM (${select}) t)`;
  const page = dashboard && rowsFor(dashboard);
  const scopedRead = order || board || dashboard;
  const projection = includeFeatures ? `, (
      SELECT to_jsonb(f) FROM public.hotel_feature_settings f
      WHERE f.tenant_id = scoped.tid::uuid AND f.property_id = scoped.pid::bigint
        AND f.hotel_slug = scoped.principal->>'hotel_slug'
    ) AS features${scopedRead ? ", tid, pid" : ""} FROM scoped` : " FROM checked";
  const extra = dashboard ? `)
    SELECT principal, decision, features,
      CASE WHEN principal->>'status' = 'active' AND decision->>'allowed' = 'true'
             AND features IS NOT NULL
             ${includeFeatures.kind === "bookings" ? "AND principal->>'role' IN ('owner','staff')" : ""}
        THEN ${page}
      END AS dashboard_rows FROM auth` : board ? `)
    SELECT principal, decision, features,
      CASE WHEN principal->>'status' = 'active' AND decision->>'allowed' = 'true'
             AND principal->>'kds_role' = 'kitchen'
        THEN ${rowsFor(require("./staff-order-projection").activeKitchenSql())}
      END AS active_tickets FROM auth` : order ? `)
    SELECT principal, decision, features,
      CASE WHEN principal->>'status' = 'active' AND decision->>'allowed' = 'true'
        THEN (SELECT to_jsonb(inputs) FROM (${orderInputsSql(true)}) inputs)
      END AS order_inputs FROM auth` : "";
  return `BEGIN; SET LOCAL statement_timeout = '${timeout}ms';${stream || scopedRead ? ' SET LOCAL jit = off;' : ''}
    WITH checked AS MATERIALIZED (
      SELECT public.task4_validate_auth_session('${sid}'::uuid,'hotel_staff'::text,${BigInt(sub)}::bigint) AS principal
      FROM pg_catalog.pg_roles
      WHERE rolname=current_user AND rolname='app_tenant_runtime'
        AND rolcanlogin AND NOT rolsuper AND NOT rolbypassrls
    )${scope}${scopedRead ? ", auth AS MATERIALIZED (" : ""}
    SELECT principal, CASE WHEN principal->>'status'='active' THEN
      saas_control.can_use((principal->>'session_id')::uuid,(principal->>'version')::bigint,
        (principal->>'tenant_id')::uuid,(principal->>'property_id')::bigint,
        '${capability}'::text,'${operation}'::text)
      END AS decision${continuity}${projection}${extra};
    COMMIT`;
}

// One restricted SQL round trip. Use only these two fixed RPCs. The slug
// is encoded, the UUID and numeric subject are validated, and no credential
// (password, PIN or bearer token) is ever interpolated into a statement.
function authLookupSql(input, timeout) {
  if (!Number.isSafeInteger(timeout) || timeout < 1) throw new TypeError("Invalid deadline");
  let begin, expression;
  if (input.kind === "staff-candidates" && typeof input.slug === "string" &&
      /^[a-z0-9-]{1,120}$/.test(input.slug)) {
    const hex = Buffer.from(input.slug, "utf8").toString("hex");
    begin = "BEGIN READ ONLY";
    expression = `public.task4_get_staff_login_candidates(convert_from(decode('${hex}','hex'),'UTF8'))`;
  } else if (input.kind === "admin-session" && input.principal_type === "platform_admin" &&
      typeof input.sid === "string" && UUID_PATTERN.test(input.sid) &&
      typeof input.sub === "string" && /^[1-9][0-9]{0,18}$/.test(input.sub)) {
    begin = "BEGIN";
    expression = `public.task4_validate_auth_session('${input.sid}'::uuid,'platform_admin'::text,${BigInt(input.sub)}::bigint)`;
  } else {
    throw createConfigError("AUTH_LOOKUP_INVALID","Invalid authentication lookup");
  }
  return `${begin}; SET LOCAL statement_timeout = '${timeout}ms';
    SELECT ${expression} AS result FROM pg_catalog.pg_roles
      WHERE rolname=current_user AND rolname='app_tenant_runtime'
        AND rolcanlogin AND NOT rolsuper AND NOT rolbypassrls;
    COMMIT`;
}

// One round trip for the small fixed dashboard reads. Keep filtered searches,
// proofs and every mutation on the parameterized transaction path.
function workspaceReadSql(session, command, timeout) {
  const { session_id: sid, version } = session;
  if (typeof sid !== "string" || !UUID_PATTERN.test(sid) ||
      !/^[1-9][0-9]{0,18}$/.test(String(version)) ||
      !Number.isSafeInteger(timeout) || timeout < 1) {
    throw createConfigError("WORKSPACE_SESSION_INVALID", "Invalid workspace context");
  }
  const args = `'${sid}'::uuid,${BigInt(version)}::bigint`;
  const runtime = "FROM pg_catalog.pg_roles WHERE rolname=current_user AND rolname='app_tenant_runtime' AND rolcanlogin AND NOT rolsuper AND NOT rolbypassrls";
  const start = `BEGIN; SET LOCAL statement_timeout = '${timeout}ms';`;
  if (!command) {
    return `${start}
      WITH summary AS MATERIALIZED (
        SELECT saas_control.execute(${args},'overview'::text,'{}'::jsonb,NULL::text,NULL::text) AS value ${runtime}
      )
      SELECT value AS overview,
        saas_control.execute(${args},'tenants.list'::text,'{}'::jsonb,NULL::text,NULL::text) AS list
      FROM summary; COMMIT`;
  }
  // A dashboard tab is one snapshot. Every constituent operation still
  // traverses saas_control.execute and its own grant checks. In particular
  // legacy businesses have no lifecycle for usage or audit to inspect.
  if (command.operation === "workspace.scope") {
    const {view, tenantId} = command.payload;
    if (!["onboarding","subscriptions","domains","usage","support","audit"].includes(view) ||
        (tenantId !== undefined && (typeof tenantId !== "string" || !UUID_PATTERN.test(tenantId)))) {
      throw createConfigError("WORKSPACE_SCOPE_INVALID", "Invalid workspace view");
    }
    const selectedId = tenantId ? `'${tenantId}'::text` : "listing->'tenants'->0->>'tenantId'";
    const plans = view === "onboarding" || view === "subscriptions"
      ? `saas_control.execute(${args},'plans.list','{}'::jsonb,NULL::text,NULL::text)` : "NULL::jsonb";
    // Usage needs the selector and enrollment flag, never the onboarding
    // records, grants, domains or subscription history. Keep each RPC's
    // authorization and the exact selected business even on an empty list.
    const selector = view === "usage" ? `jsonb_build_object('tenants', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'tenantId', item->'tenantId', 'displayName', item->'displayName') ORDER BY pos), '[]'::jsonb)
      FROM jsonb_array_elements(listing->'tenants') WITH ORDINALITY AS businesses(item,pos)
    ))` : "listing";
    const selection = view === "usage" ? `CASE WHEN detail IS NOT NULL THEN
      jsonb_build_object('tenant',jsonb_build_object('tenantId',detail->'tenant'->'tenantId',
        'managed',detail->'tenant'->'managed')) END` : "detail";
    const operation = view === "usage" ? "usage.get" : view === "audit" ? "audit.list" : null;
    const extra = operation ? `CASE WHEN (detail->'tenant'->>'managed')::boolean IS DISTINCT FROM false AND tid IS NOT NULL
      THEN saas_control.execute(${args},'${operation}',jsonb_build_object('tenantId',tid),NULL::text,NULL::text) END` : "NULL::jsonb";
    return `${start}
      WITH businesses AS MATERIALIZED (
        SELECT saas_control.execute(${args},'tenants.list','{}'::jsonb,NULL::text,NULL::text) AS listing ${runtime}
      ), selection AS MATERIALIZED (
        SELECT listing, ${selectedId} AS tid FROM businesses
      ), scoped AS MATERIALIZED (
        SELECT listing, tid, CASE WHEN tid IS NOT NULL THEN
          saas_control.execute(${args},'tenants.get',jsonb_build_object('tenantId',tid),NULL::text,NULL::text)
        END AS detail FROM selection
      )
      SELECT ${selector} AS listing, ${selection} AS detail, ${plans} AS prices, ${extra} AS additional FROM scoped; COMMIT`;
  }
  const { operation, payload, idempotencyKey: key, stepupToken } = command;
  if (stepupToken || typeof key !== "string" || !UUID_PATTERN.test(key)) return null;
  const scoped = ["tenants.get", "usage.get", "readiness.get", "audit.list"].includes(operation);
  if (scoped) {
    if (Object.keys(payload).length !== 1 || typeof payload.tenantId !== "string" || !UUID_PATTERN.test(payload.tenantId)) return null;
  } else if (!["tenants.list","plans.list"].includes(operation) || Object.keys(payload).length) return null;
  const data = scoped ? `{"tenantId":"${payload.tenantId}"}` : "{}";
  return `${start} SELECT saas_control.execute(${args},'${operation}'::text,'${data}'::jsonb,'${key}'::text,NULL::text) AS result ${runtime}; COMMIT`;
}

async function readWorkspace(session, command) {
  const sql = workspaceReadSql(session, command, getStatementTimeoutMs());
  if (!sql) return null;
  const started = performance.now();
  try {
    const results = await getTenantPool().query(sql);
    if (results[3]?.command !== "COMMIT" || results[2]?.rows?.length !== 1) {
      throw createConfigError("WORKSPACE_UNVERIFIED", "Workspace lookup did not complete");
    }
    metrics.database({durationMs:performance.now()-started});
    return results[2].rows[0];
  } catch (error) {
    metrics.database({durationMs:performance.now()-started, code:error.code || "UNKNOWN"});
    throw error;
  }
}

async function readAuthLookup(input) {
  const sql = authLookupSql(input, getStatementTimeoutMs());
  const started = performance.now();
  try {
    // A burst of staff logins can otherwise occupy every database connection.
    // Each validated slug gets its own queue. Every caller still runs a
    // fresh read-only lookup. No PIN, result or digest is cached or reused.
    const pool = getTenantPool();
    const results = input.kind === "staff-candidates"
      ? await loginBatch(pool, input.slug, sql, ["BEGIN","SET","SELECT","COMMIT"])
      : await pool.query(sql);
    if (results[3]?.command !== "COMMIT" || results[2]?.rows?.length !== 1) {
      throw createConfigError("AUTH_LOOKUP_UNVERIFIED","Restricted authentication lookup did not complete");
    }
    metrics.database({durationMs:performance.now()-started});
    return results[2].rows[0].result;
  } catch (error) {
    metrics.database({durationMs:performance.now()-started, code:error.code || "UNKNOWN"});
    throw error;
  }
}

function staffAccessBatchKey(claims) {
  // Verified JWT scope is only a scheduling hint. Each SELECT still calls
  // task4_validate_auth_session and can_use for its own session. The route
  // checks the returned principal against every signed identity field.
  const {tenantId, propertyId} = normalizeTenantContext({
    tenantId:claims.tenant_id, propertyId:claims.property_id
  });
  return `access:${tenantId}:${propertyId}`;
}

async function readStaffAccess(claims, capability, operation, includeFeatures = false) {
  const sql = staffAccessSql(claims, capability, operation, getStatementTimeoutMs(), includeFeatures);
  const started = performance.now();
  try {
    // Dashboard reads at one property can share a wire round trip.
    // History can be much larger than the other projections. Start it
    // immediately so neither another history nor a small read has to
    // wait for the whole combined response on one database connection.
    const dashboard = includeFeatures && typeof includeFeatures === "object";
    // Send active Kitchen lists immediately, including the login snapshot.
    const smallRead = includeFeatures === true || (dashboard && includeFeatures.kind !== "orders");
    const results = operation === "read" && smallRead && claims.tenant_id && claims.property_id
      ? await accessBatch(getTenantPool(), staffAccessBatchKey(claims), sql,
          dashboard ? ["BEGIN","SET","SET","SELECT","COMMIT"] : ["BEGIN","SET","SELECT","COMMIT"])
      : await getTenantPool().query(sql);
    // Optional transaction-local tuning adds a SET before the access query.
    const row = results.at(-2)?.rows?.[0];
    if (results.at(-1)?.command !== "COMMIT" || !row?.principal) {
      throw createConfigError("STAFF_ACCESS_UNVERIFIED","Access check did not complete");
    }
    metrics.database({durationMs:performance.now()-started});
    return row;
  } catch (error) {
    metrics.database({durationMs:performance.now()-started, code:error.code || "UNKNOWN"});
    throw error;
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
  readWorkspace,
  workspaceReadSql,
  prepareStaffPool,
  authLookupSql,
  readAuthLookup,
  staffAccessSql,
  staffAccessBatchKey,
  orderInputsSql,
  staffSnapshotSql,
  readStaffSnapshot,
  readTenantSnapshot: readStaffSnapshot,
  readStaffAccess,
  closeTenantPool,
  createRestrictedRuntimePool,
  getTenantPoolDiagnostics,
  runtimePoolLimit,
  normalizeTenantContext,
  runAuthTransaction,
  runTenantTransaction,
  runTableOrder,
  runScopedLogin,
  withAuthTransaction,
  withTenantTransaction
};
