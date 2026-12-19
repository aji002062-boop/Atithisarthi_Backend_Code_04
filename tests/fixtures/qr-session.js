"use strict";

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const express = require("express");

Object.assign(process.env, {
  NODE_ENV: "test", SUPABASE_URL: "https://fixture.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "fixture", JWT_SECRET: randomUUID(),
  AUTH_REFRESH_COOKIE_SECURE: "true", AUTH_REFRESH_COOKIE_SAME_SITE: "none",
  TENANT_RUNTIME_WRITES_ENABLED: "false"
});


const qr = require("../../utils/secure-qr");
const links = [qr.generateOpaqueQrToken(), qr.generateOpaqueQrToken()];
const slug = "fixture";
const rows = {
  restaurant_table_qr_tokens: links.map((token, i) => ({
    token_hash: qr.hashSecret(token), id: i + 1, restaurant_table_id: i + 1, token_version: 1,
    is_active: true, revoked_at: null, hotel_slug: slug
  })),
  restaurant_tables: links.map((_, i) => ({
    id: i + 1, hotel_slug: slug, table_code: String(i + 1), operational_status: "active", is_active: true
  })),
  hotel_profiles: [{ hotel_slug: slug, hotel_name: "Fixture" }],
  qr_customer_sessions: [], qr_security_events: [], qr_order_submissions: [], orders: []
};
let release = "cash";
const database = {
  from(table) {
    let results = rows[table];
    return {
      select() { return this; },
      update() { return this; },
      insert(values) {
        results = values.map(value => ({ ...value, id: randomUUID(), public_reference: randomUUID() }));
        rows[table].push(...results);
        return this;
      },
      eq(k, v) { results = results.filter(row => row[k] === v); return this; },
      is(k, v) { return this.eq(k, v); },
      single() { return { data: results[0] }; },
      maybeSingle() { return this.single(); }
    };
  },
  rpc(name, args) {
    assert.equal(name, "submit_secure_qr_table_order");
    const session = rows.qr_customer_sessions.find(row => row.session_token_hash === args.p_session_hash);
    assert.equal(args.p_token_hash, rows.restaurant_table_qr_tokens[session.restaurant_table_id - 1].token_hash);
    const key = session.id + args.p_idempotency_key_hash;
    const previous = rows.qr_order_submissions.find(row => row.key === key);
    if (previous) return { data: { ok: true, duplicate: true, submission: previous } };
    const order = args.p_order;
    const submission = { key, hotel_slug: slug, qr_session_id: session.id, order_id: randomUUID(),
      round_sequence: 1, status: "new", row_version: 1, public_reference: order.submissionReference, items: order.items };
    rows.orders.push({ id: submission.order_id, hotel_slug: slug, kitchen_status: "new" });
    rows.qr_order_submissions.push(submission);
    return { data: { ok: true, firstOrder: true, submission } };
  }
};

// Exercise Express serialization and the actual session, table and CSRF checks
// with no connection to a real property, order queue or payment service.
function stub(path, exports) {
  const id = require.resolve(path);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
stub("../../utils/supabase", { supabase: database });
stub("../../utils/tenant-route-database", { getTenantMutationClient: () => database });
stub("../../routes/orders", {
  calculateVerifiedOrderPricing: async ({ items }) => ({
    hotel: { hotel_name: "Fixture" }, items: items.map(item => ({ ...item, name: "Tea" })), totals: { total: 10 }
  }),
  isActiveTableOrderUniqueConflict: () => false,
  buildVerifiedOrderSummary: () => "Fixture"
});
stub("../../middleware/require-hotel-feature", { ensureHotelFeatureEnabled: async () => true });
stub("../../utils/public-hotel-access", { ensurePublicHotelAccess: async () => ({ sh_guest_release: release }) });
stub("../../utils/hotel-ordering-settings", {
  ...require("../../utils/hotel-ordering-settings"),
  fetchHotelOrderingSettings: async () => ({
    customerOrderingEnabled: true, cashOnDeliveryEnabled: true, manualUpiPaymentEnabled: true
  })
});
const app = express();
app.use(express.json());
app.use("/api/public/qr", require("../../routes/public-qr"));

module.exports = { app, links, rows, setRelease(value) { release = value; } };
