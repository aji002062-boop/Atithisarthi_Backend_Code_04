"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { createSupportNotificationIntentProcessor } = require("../utils/support-notification-intent-processor");

const TENANT = "11111111-1111-4111-8111-111111111111";
const RPC = "task7d_create_support_source_with_intent";
const plain = value => JSON.parse(JSON.stringify(value));
const event = (change = {}) => ({
  id: "100", tenant_id: TENANT, property_id: "10", hotel_slug: "fixture-hotel",
  source_type: "support_request", source_id: "20", event_type: "support_request_created",
  status: "pending", payload: { supportRequestId: 20, requestType: "help" }, ...change
});

function loadSource(env, state) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../utils/support-notification-source.js"), "utf8"), {
    module, exports: module.exports,
    require(name) {
      if (name === "../config/env") return { env };
      if (name === "./notification-live") return { publishNotificationEvent(row) {
        state.published.push(row);
        if (state.failPublish) throw new Error("SYNTHETIC_SSE_FAILURE");
      } };
      if (name === "./logger") return { warn(...args) { state.logs.push(args); } };
      throw new Error("UNAPPROVED_SUPPORT_SOURCE_DEPENDENCY:" + name);
    }
  });
  return module.exports;
}

function sourceFixture({ enabled = false, writes = true, shared = true } = {}) {
  const state = { inserted: [], rpcs: [], published: [], legacy: [], logs: [] };
  const record = {
    tenant_id: TENANT, property_id: "10", hotel_slug: "fixture-hotel", hotel_name: "Fixture Hotel",
    order_id: "ORDER-42", table_number: "T1", request_type: "help", status: "new", order_status: "new",
    message: "Customer requested staff help from the order tracking page.", source: "order_tracking",
    metadata: { orderSource: "qr", orderType: "dine-in" }, updated_at: "2026-10-30T00:00:00Z"
  };
  const sourceRow = (input, rpcMode = false) => ({ ...input, id: rpcMode ? "20" : 20, created_at: "2026-10-30T00:00:00Z", ...state.sourceChange });
  const database = {
    from(table) {
      assert.equal(table, "order_support_requests");
      return {
        insert(records) { state.inserted.push({ table, records }); this.data = sourceRow(records[0]); return this; },
        select() { return this; },
        async single() { return { data: state.insertError ? null : this.data, error: state.insertError || null }; }
      };
    },
    rpc(name, args) {
      state.rpcs.push({ name, args });
      return { async single() {
        if (state.rpcError) return { data: null, error: state.rpcError };
        const source = sourceRow(args.p_source, true);
        const result = { source_record: source, notification_event: event({
          tenant_id: source.tenant_id, property_id: source.property_id, hotel_slug: source.hotel_slug,
          source_id: source.id, ...state.notificationChange
        }) };
        const value = state.resultChange ? state.resultChange(result) : result;
        return { data: state.directResult ? value : { [RPC]: value }, error: null };
      } };
    }
  };
  const env = { task7SupportNotificationOutboxEnabled: enabled, tenantRuntimeWritesEnabled: writes, task7NotificationLeasesEnabled: shared };
  return { state, record, database, env, api: loadSource(env, state) };
}

test("support adapter default-off preserves the exact ordinary insert and never publishes or calls RPC", async () => {
  const x = sourceFixture(), result = await x.api.insertSupportNotificationSource({ databaseClient: x.database, record: x.record });
  assert.equal(result.data.id, 20); assert.equal(result.intentPersisted, false);
  assert.deepEqual(plain(x.state.inserted), [{ table: "order_support_requests", records: [x.record] }]);
  assert.equal(x.state.rpcs.length + x.state.published.length, 0);
});

test("enabled support adapter uses only its restricted RPC and publishes the committed support card", async () => {
  for (const directResult of [false, true]) {
    const x = sourceFixture({ enabled: true }); x.state.directResult = directResult;
    const result = await x.api.insertSupportNotificationSource({ databaseClient: x.database, record: x.record });
    assert.equal(result.error, null); assert.equal(result.intentPersisted, true);
    assert.equal(result.data.order_id, "ORDER-42"); assert.equal(x.state.inserted.length, 0);
    assert.equal(x.state.rpcs.length, 1); assert.equal(x.state.rpcs[0].name, RPC);
    assert.deepEqual(plain(x.state.rpcs[0].args), { p_source: x.record });
    assert.equal(x.state.published.length, 1); assert.equal(x.state.published[0].source_type, "support_request");
  }
});

test("support outbox prerequisites and missing RPC fail closed without privileged or legacy fallback", async () => {
  for (const options of [{ writes: false }, { shared: false }, {}]) {
    const x = sourceFixture({ enabled: true, ...options });
    if (!Object.keys(options).length) x.state.rpcError = { code: "42883", message: "SYNTHETIC_MISSING_RPC" };
    const result = await x.api.insertSupportNotificationSource({ databaseClient: x.database, record: x.record });
    assert.ok(result.error); assert.equal(result.intentPersisted, false);
    assert.equal(x.state.inserted.length + x.state.published.length, 0);
  }
});

test("support adapter rejects wrong scope, unsupported canonical identity and unsafe numeric identifiers", async () => {
  for (const change of [
    { tenant_id: "22222222-2222-4222-8222-222222222222" }, { property_id: "11" }, { hotel_slug: "other-hotel" },
    { source_type: "order" }, { event_type: "order_created" }, { source_id: "21" },
    { id: 9007199254740992 }, { property_id: 9007199254740992 }, { payload: [] }
  ]) {
    const x = sourceFixture({ enabled: true }); x.state.notificationChange = change;
    const result = await x.api.insertSupportNotificationSource({ databaseClient: x.database, record: x.record });
    assert.ok(result.error); assert.equal(result.intentPersisted, false); assert.equal(x.state.published.length, 0);
  }
  for (const change of [{ id: 9007199254740992 }, { tenant_id: "other-tenant" }, { property_id: "11" }, { hotel_slug: "other-hotel" }, { order_id: "OTHER-ORDER" }]) {
    const x = sourceFixture({ enabled: true }); x.state.sourceChange = change;
    const result = await x.api.insertSupportNotificationSource({ databaseClient: x.database, record: x.record });
    assert.ok(result.error); assert.equal(x.state.published.length, 0);
  }
});

test("malformed RPC envelopes cannot be accepted as a durable support intent", async () => {
  for (const change of [() => null, () => ({}), value => ({ source_record: value.source_record }), value => ({ notification_event: value.notification_event }), () => []]) {
    const x = sourceFixture({ enabled: true }); x.state.resultChange = change;
    assert.ok((await x.api.insertSupportNotificationSource({ databaseClient: x.database, record: x.record })).error);
    assert.equal(x.state.published.length, 0);
  }
});

test("support adapter preserves lossless bigint strings and post-commit SSE failure never undoes success", async () => {
  const x = sourceFixture({ enabled: true });
  x.state.sourceChange = { id: "9007199254740993" };
  x.state.notificationChange = { id: "9007199254740995", source_id: "9007199254740993" };
  x.state.failPublish = true;
  const result = await x.api.insertSupportNotificationSource({ databaseClient: x.database, record: x.record });
  assert.equal(result.intentPersisted, true); assert.equal(result.data.id, "9007199254740993");
  assert.equal(x.state.rpcs.length, 1); assert.equal(x.state.inserted.length, 0);
});

function routeFixture(options = {}) {
  const x = sourceFixture(options), routes = [], noop = (_req, _res, next) => next();
  const order = { id: "ORDER-42", hotel_slug: "fixture-hotel", hotel_name: "Fixture Hotel", table_number: "T1", order_type: "dine-in", order_source: "qr", status: "new", ...options.order };
  x.state.trackingReads = [];
  const supabase = { from(table) { return {
    filters: [], select() { return this; }, eq(key, value) { this.filters.push([key, value]); return this; },
    async maybeSingle() {
      if (table === "hotel_profiles") return { data: { owner_whatsapp_number: "919000000000" }, error: null };
      if (table === "hotels") return { data: { whatsapp_number: "919000000000" }, error: null };
      assert.equal(table, "orders"); x.state.trackingReads.push(this.filters);
      const filters = Object.fromEntries(this.filters);
      return { data: filters.tracking_token === "synthetic-token" && filters.id === order.id && filters.hotel_slug === order.hotel_slug ? order : null, error: options.trackingError || null };
    }
  }; } };
  const limiter = () => noop; limiter.ipKeyGenerator = value => value;
  const deps = {
    express: { Router() { return { post(...args) { routes.push(args); }, get() {} }; } }, "express-rate-limit": limiter,
    "../utils/supabase": { supabase }, "../utils/tenant-route-database": { getTenantMutationClient() { return x.database; } },
    "../utils/tenant-request-context": { getTenantRequestScope() { return { tenantId: TENANT, propertyId: "10", propertySlug: "fixture-hotel" }; } },
    "../utils/public-hotel-access": { async ensurePublicHotelAccess(_req, res) {
      if (options.denied) { res.status(403).json({ success: false, message: "Origin denied" }); return null; }
      return { tenant_id: TENANT, id: "10", slug: "fixture-hotel" };
    } },
    "../config/env": { env: x.env }, "../utils/tenant-public-order-tracking": {},
    "../utils/order-tracking": { isMissingOrderTrackingColumnsError() { return false; } },
    "../utils/notifications": { createNotificationEventSafely(input) { x.state.legacy.push(input); } },
    "../utils/support-notification-source": x.api,
    "../utils/hotel-feature-settings": {}, "../utils/hotel-ordering-settings": {}, "../utils/order-item-snapshots": {},
    "../utils/exact-money": {}, "../utils/menu-combos": {}, "../utils/menu-categories": {}, "../utils/order-idempotency": {},
    "../middleware/require-hotel-feature": { requireHotelFeature() { return (req, res, next) => options.featureDenied ? res.status(403).json({ success: false, message: "Food disabled" }) : next(); } }
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../routes/order-tracking.js"), "utf8"), {
    module, exports: module.exports, require(name) { if (!(name in deps)) throw new Error("UNAPPROVED_SUPPORT_ROUTE_DEPENDENCY:" + name); return deps[name]; },
    process: { env: {} }, console: { error() {}, warn() {} }
  });
  const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  const route = routes.find(args => args[0] === "/:hotelSlug/:orderId/support-requests"); assert.ok(route);
  return { ...x, order, response, async run({ params = {}, body = {}, query = {} } = {}) {
    const req = { params: { hotelSlug: "fixture-hotel", orderId: "ORDER-42", ...params }, body: { token: "synthetic-token", requestType: "help", ...body }, query, ip: "127.0.0.1" };
    const handlers = route.slice(1), runAt = index => index >= handlers.length ? undefined : handlers[index](req, response, () => runAt(index + 1));
    await runAt(0); return response;
  } };
}

test("actual support route keeps bill/help response and legacy payload byte values when flag is off", async () => {
  for (const requestType of ["bill", "help"]) {
    const x = routeFixture(), res = await x.run({ body: { requestType } });
    assert.equal(res.statusCode, 201); assert.equal(res.body.saved, true); assert.equal(x.state.legacy.length, 1);
    assert.deepEqual(plain(res.body.supportRequest), { id: "20", hotelSlug: "fixture-hotel", orderId: "ORDER-42", tableNumber: "T1", requestType, status: "new", createdAt: "2026-10-30T00:00:00Z" });
    assert.equal(res.body.message, "Support request saved"); assert.match(res.body.whatsappLink, /^https:\/\/wa\.me\/919000000000\?text=/);
    assert.deepEqual(plain(x.state.legacy[0].payload), {
      supportRequestId: 20, hotelName: "Fixture Hotel", hotelSlug: "fixture-hotel", orderId: "ORDER-42", tableNumber: "T1", requestType,
      status: "new", orderStatus: "new", message: requestType === "bill" ? "Customer requested the bill from the order tracking page." : "Customer requested staff help from the order tracking page.", source: "order_tracking"
    });
    assert.equal(x.state.legacy[0].sourceType, "support_request"); assert.equal(x.state.rpcs.length, 0);
  }
});

test("actual enabled support route preserves 201 and WhatsApp response while suppressing only its legacy notification", async () => {
  for (const requestType of ["bill", "help"]) {
    const legacy = routeFixture(), enabled = routeFixture({ enabled: true });
    const oldRes = await legacy.run({ body: { requestType } }), newRes = await enabled.run({ body: { requestType } });
    assert.deepEqual(plain(newRes.body), plain(oldRes.body)); assert.equal(newRes.statusCode, oldRes.statusCode);
    assert.equal(enabled.state.legacy.length + enabled.state.inserted.length, 0);
    assert.equal(enabled.state.rpcs.length, 1); assert.equal(enabled.state.published.length, 1);
    assert.equal(enabled.state.rpcs[0].args.p_source.request_type, requestType);
  }
});

test("actual route tracking token, origin, feature, type, table and closed-order guards protect both insert paths", async () => {
  for (const enabled of [false, true]) {
    for (const [options, request, status] of [
      [{}, { body: { token: "" } }, 400], [{}, { body: { token: "wrong" } }, 404],
      [{}, { body: { requestType: "unknown" } }, 400], [{ denied: true }, {}, 403], [{ featureDenied: true }, {}, 403],
      [{ order: { table_number: "", order_type: "delivery", order_source: "website" } }, {}, 400],
      [{ order: { status: "completed" } }, {}, 409], [{ order: { status: "cancelled" } }, {}, 409], [{ order: { status: "payment_failed" } }, {}, 409]
    ]) {
      const x = routeFixture({ enabled, ...options }); assert.equal((await x.run(request)).statusCode, status);
      assert.equal(x.state.inserted.length + x.state.rpcs.length + x.state.legacy.length + x.state.published.length, 0);
    }
  }
});

test("missing support storage retains exact successful unsaved WhatsApp fallback on both paths", async () => {
  const results = [];
  for (const enabled of [false, true]) {
    const x = routeFixture({ enabled });
    const error = { code: "42P01", message: 'relation "public.order_support_requests" does not exist' };
    if (enabled) x.state.rpcError = error; else x.state.insertError = error;
    const res = await x.run(); assert.equal(res.statusCode, 200); assert.equal(res.body.success, true); assert.equal(res.body.saved, false);
    assert.equal(res.body.message, "Support request storage is not initialized yet; WhatsApp fallback remains available.");
    assert.equal(x.state.legacy.length + x.state.published.length, 0); assert.ok(res.body.whatsappLink); results.push(plain(res.body));
  }
  assert.deepEqual(results[0], results[1]);
});

test("missing private support tables and RPC never masquerade as the public unsaved fallback", async () => {
  for (const error of [
    { code: "42P01", message: 'relation "public.task7d_support_notification_intents" does not exist' },
    { code: "42P01", message: "PRIVATE_INFRASTRUCTURE_MISSING" },
    { code: "42P01", message: 'relation "public.task7d_support_notification_intents" does not exist', details: 'INSERT into order_support_requests triggered the error' },
    { code: "PGRST205", message: "Could not find the table 'public.task7d_support_notification_intents' in the schema cache", hint: "order_support_requests source exists" },
    { code: "42883", message: "RPC missing" }, { code: "PGRST202", message: "RPC absent from schema cache" }
  ]) {
    const x = routeFixture({ enabled: true }); x.state.rpcError = error;
    const res = await x.run(); assert.equal(res.statusCode, 500); assert.equal(res.body.success, false);
    assert.equal(x.state.inserted.length + x.state.legacy.length + x.state.published.length, 0);
  }
});

test("enabled support route fails closed for prerequisites yet survives committed publication failure", async () => {
  for (const patch of [{ writes: false }, { shared: false }]) {
    const x = routeFixture({ enabled: true, ...patch }); assert.equal((await x.run()).statusCode, 500);
    assert.equal(x.state.inserted.length + x.state.legacy.length + x.state.published.length, 0);
  }
  const x = routeFixture({ enabled: true }); x.state.failPublish = true;
  assert.equal((await x.run()).statusCode, 201); assert.equal(x.state.legacy.length, 0);
});

function processorFixture(events = [event()], options = {}) {
  const state = { delivered: [], acked: [], logs: [], metrics: [] };
  const processor = createSupportNotificationIntentProcessor({
    list: async () => events,
    deliver: async row => { state.delivered.push(row); if (options.throwDelivery) throw new Error("PRIVATE_SUPPORT_DIAGNOSTIC"); return { ...row, status: options.status || "sent", ...options.change }; },
    ack: async id => { state.acked.push(id); return options.ack !== false; },
    publish() { if (options.failPublish) throw new Error("SYNTHETIC_SSE_FAILURE"); },
    metrics: { worker(name, patch) { assert.equal(name, "support_notification_intents"); state.metrics.push(patch); } },
    logger: { warn(...args) { state.logs.push(args); } }
  });
  return { state, processor };
}

test("support processor handles only explicit persisted support intents and deduplicates selector rows", async () => {
  for (const status of ["sent", "skipped"]) {
    const row = event(), x = processorFixture([row, row], { status, failPublish: true });
    assert.equal((await x.processor.processBatch()).processed, 1);
    assert.equal(x.state.delivered.length, 1); assert.deepEqual(x.state.acked, ["100"]);
    assert.equal(x.state.metrics.at(-1).running, false);
  }
});

test("unsupported source, wrong event, owner and unsafe identifiers never reach support delivery", async () => {
  for (const change of [
    { source_type: "order" }, { source_type: "reservation" }, { event_type: "order_created" },
    { tenant_id: null }, { property_id: "0" }, { hotel_slug: " fixture-hotel" },
    { id: 9007199254740992 }, { source_id: {} }, { source_id: 9007199254740992 }, { payload: [] }
  ]) {
    const x = processorFixture([event(change)]); await x.processor.processBatch();
    assert.equal(x.state.delivered.length + x.state.acked.length, 0);
  }
});

test("failed ambiguous changed-scope or rejected-ACK support outcomes remain pending without leaking errors", async () => {
  for (const options of [{ status: "failed" }, { status: "pending" }, { status: "processing" }, { throwDelivery: true }, { change: { source_id: "21" } }, { change: { hotel_slug: "other-hotel" } }, { ack: false }]) {
    const x = processorFixture([event()], options); assert.equal((await x.processor.processBatch()).processed, 0);
    if (options.ack !== false) assert.equal(x.state.acked.length, 0);
    assert.ok(!JSON.stringify(x.state.logs).includes("PRIVATE_SUPPORT_DIAGNOSTIC"));
  }
});

test("support selector errors release overlap guard and batches cannot exceed the requested bound", async () => {
  let release, entered;
  const waiting = new Promise(resolve => { release = resolve; }), ready = new Promise(resolve => { entered = resolve; });
  const processor = createSupportNotificationIntentProcessor({
    list: async () => { entered(); await waiting; throw new Error("PRIVATE_SELECTOR_ERROR"); }, deliver() {}, ack() {}, metrics: { worker() {} }, logger: { warn() {} }
  });
  const first = processor.processBatch(); await ready; assert.equal((await processor.processBatch()).skipped, true);
  release(); await assert.rejects(first); assert.equal(processor.isProcessing(), false);
  const x = processorFixture([event(), event({ id: "101" })]); await assert.rejects(x.processor.processBatch({ limit: 1 }));
  assert.equal(x.state.delivered.length, 0);
});

test("actual support worker remains off without every prerequisite and makes no RPC or timer", () => {
  for (const env of [{}, { task7SupportNotificationOutboxEnabled: true }, { task7SupportNotificationOutboxEnabled: true, task7NotificationLeasesEnabled: true }]) {
    const state = { rpc: 0, timers: 0 };
    const deps = {
      "../config/env": { env }, "../utils/supabase": { supabase: { rpc() { state.rpc++; throw new Error("UNEXPECTED_RPC"); } } },
      "../utils/logger": { warn() {} }, "../utils/operational-metrics": { metrics: { worker() {} } },
      "../utils/notification-live": { publishNotificationEvent() {} }, "../utils/notifications": { processNotificationEventDelivery() {} },
      "../utils/support-notification-intent-processor": { createSupportNotificationIntentProcessor }
    };
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../workers/support-notification-intent-worker.js"), "utf8"), {
      module, exports: module.exports, require(name) { if (!(name in deps)) throw new Error("UNAPPROVED_WORKER_DEPENDENCY:" + name); return deps[name]; },
      setInterval() { state.timers++; return { unref() {} }; }, clearInterval() {}
    });
    assert.equal(module.exports.startSupportNotificationIntentWorker(), null); module.exports.stopSupportNotificationIntentWorker();
    assert.equal(state.rpc + state.timers, 0);
  }
});

test("enabled actual support worker uses bounded explicit selector and shared broker, starts once and cleans its timer", async () => {
  const row = event(), state = { rpcs: [], deliveries: [], published: [], timers: 0, cleared: [], warnings: [] };
  const timer = { unref() {} }, env = { task7SupportNotificationOutboxEnabled: true, task7NotificationLeasesEnabled: true, tenantRuntimeWritesEnabled: true };
  let acknowledged;
  const done = new Promise(resolve => { acknowledged = resolve; });
  const supabase = { async rpc(name, args) {
    state.rpcs.push({ name, args });
    if (name === "task7d_list_support_notification_intents") return { data: [row], error: null };
    assert.equal(name, "task7d_ack_support_notification_intent"); acknowledged(); return { data: true, error: null };
  } };
  const deps = {
    "../config/env": { env }, "../utils/supabase": { supabase },
    "../utils/logger": { warn(...args) { state.warnings.push(args); } },
    "../utils/operational-metrics": { metrics: { worker() {} } },
    "../utils/notification-live": { publishNotificationEvent(value) { state.published.push(value); } },
    "../utils/notifications": { async processNotificationEventDelivery(value, options) { state.deliveries.push({ value, options }); return { ...value, status: "sent" }; } },
    "../utils/support-notification-intent-processor": { createSupportNotificationIntentProcessor }
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../workers/support-notification-intent-worker.js"), "utf8"), {
    module, exports: module.exports, require(name) { if (!(name in deps)) throw new Error("UNAPPROVED_WORKER_DEPENDENCY:" + name); return deps[name]; },
    setInterval(_callback, interval) { assert.equal(interval, 2000); state.timers++; return timer; }, clearInterval(value) { state.cleared.push(value); }
  });
  assert.equal(module.exports.startSupportNotificationIntentWorker(), timer);
  assert.equal(module.exports.startSupportNotificationIntentWorker(), timer);
  await done;
  module.exports.stopSupportNotificationIntentWorker(); module.exports.stopSupportNotificationIntentWorker();
  assert.equal(state.timers, 1); assert.deepEqual(state.cleared, [timer]);
  assert.deepEqual(plain(state.rpcs), [
    { name: "task7d_list_support_notification_intents", args: { p_limit: 25 } },
    { name: "task7d_ack_support_notification_intent", args: { p_event_id: "100" } }
  ]);
  assert.equal(state.deliveries.length, 1); assert.equal(state.deliveries[0].value, row);
  assert.equal(state.deliveries[0].options.databaseClient, supabase); assert.equal(state.published[0], row);
  assert.equal(state.warnings.length, 0);
});
