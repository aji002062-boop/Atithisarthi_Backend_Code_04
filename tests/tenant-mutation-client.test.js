"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

process.env.SUPABASE_URL ||= "https://tenant-mutations.invalid";
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "not-used";
process.env.JWT_SECRET ||= "not-used";

const {
  createTenantMutationClient
} = require("../utils/tenant-mutation-client");

const SCOPE = {
  tenantId: "ce77cfbd-40ea-4257-b78f-756ef5a0ec56",
  propertyId: "1",
  propertySlug: "hotel-sai-raj"
};

function createRunner(rows = []) {
  const calls = [];
  return {
    calls,
    runner: async (context, work, options) => {
      calls.push({ context, options });
      return work({
        async query(sql, params) {
          calls.push({ sql, params });
          return { rows };
        }
      });
    }
  };
}

test("scoped insert uses the restricted writable transaction and returns one row", async () => {
  const fake = createRunner([{ id: 7, hotel_slug: SCOPE.propertySlug }]);
  const client = createTenantMutationClient(SCOPE, { transactionRunner: fake.runner });
  const result = await client
    .from("inquiries")
    .insert([{
      tenant_id: SCOPE.tenantId,
      property_id: SCOPE.propertyId,
      hotel_slug: SCOPE.propertySlug,
      name: "TASK3G TEST"
    }])
    .select("id,hotel_slug")
    .single();

  assert.equal(result.error, null);
  assert.deepEqual(result.data, { id: 7, hotel_slug: SCOPE.propertySlug });
  assert.deepEqual(fake.calls[0], {
    context: { tenantId: SCOPE.tenantId, propertyId: SCOPE.propertyId },
    options: { readOnly: false }
  });
  assert.match(fake.calls[1].sql, /^INSERT INTO public\."inquiries"/);
  assert.match(fake.calls[1].sql, /RETURNING "id", "hotel_slug"$/);
});

test("insert derives ownership from canonical scope and rejects conflicts", async () => {
  const fake = createRunner([{ id: 8, hotel_slug: SCOPE.propertySlug }]);
  const client = createTenantMutationClient(SCOPE, { transactionRunner: fake.runner });
  const result = await client
    .from("inquiries")
    .insert({ name: "TASK3G OWNERSHIP" })
    .select("id,hotel_slug")
    .single();

  assert.equal(result.error, null);
  assert.deepEqual(fake.calls[1].params.slice(-3), [
    SCOPE.tenantId,
    SCOPE.propertyId,
    SCOPE.propertySlug
  ]);
  assert.throws(
    () => client.from("inquiries").insert({
      name: "TASK3G CONFLICT",
      hotel_slug: "the-food-garden"
    }),
    { code: "TENANT_MUTATION_SCOPE_CONFLICT" }
  );
});

test("scoped select uses a read-only restricted transaction", async () => {
  const fake = createRunner([{ id: 3, hotel_slug: SCOPE.propertySlug }]);
  const client = createTenantMutationClient(SCOPE, { transactionRunner: fake.runner });
  const result = await client
    .from("notification_events")
    .select("id,hotel_slug")
    .eq("hotel_slug", SCOPE.propertySlug)
    .limit(1)
    .maybeSingle();
  assert.equal(result.error, null);
  assert.equal(result.data.id, 3);
  assert.deepEqual(fake.calls[0].options, { readOnly: true });
  assert.match(fake.calls[1].sql, /^SELECT "id", "hotel_slug" FROM public\."notification_events"/);
  assert.match(fake.calls[1].sql, /LIMIT 1$/);
});

test("scoped update cannot alter ownership and compiles reviewed filters", async () => {
  const fake = createRunner([{ id: 9, status: "resolved" }]);
  const client = createTenantMutationClient(SCOPE, { transactionRunner: fake.runner });
  const result = await client
    .from("inquiries")
    .update({ status: "resolved" })
    .eq("id", 9)
    .eq("hotel_slug", SCOPE.propertySlug)
    .select("id,status")
    .maybeSingle();

  assert.equal(result.error, null);
  assert.match(fake.calls[1].sql, /^UPDATE public\."inquiries" SET "status" = \$1 WHERE "id" = \$2 AND "hotel_slug" = \$3/);
  assert.deepEqual(fake.calls[1].params, ["resolved", 9, SCOPE.propertySlug]);

  const forbidden = await client
    .from("inquiries")
    .update({ tenant_id: "01d26c08-4fea-44f2-837a-61f546aa31c2" })
    .eq("id", 9);
  assert.equal(forbidden.data, null);
  assert.equal(forbidden.error.code, "TENANT_MUTATION_OWNERSHIP_IMMUTABLE");
});

test("unscoped deletes and non-manifest tables fail closed", async () => {
  const fake = createRunner([]);
  const client = createTenantMutationClient(SCOPE, { transactionRunner: fake.runner });
  const deletion = await client.from("gallery_items").delete();
  assert.equal(deletion.error.code, "TENANT_MUTATION_UNSCOPED_DELETE");
  assert.throws(
    () => client.from("admin_users"),
    { code: "TENANT_MUTATION_TABLE_FORBIDDEN" }
  );
});

test("upsert excludes ownership columns from conflict updates", async () => {
  const fake = createRunner([{ hotel_slug: SCOPE.propertySlug }]);
  const client = createTenantMutationClient(SCOPE, { transactionRunner: fake.runner });
  const result = await client
    .from("hotel_ordering_settings")
    .upsert([{
      tenant_id: SCOPE.tenantId,
      property_id: SCOPE.propertyId,
      hotel_slug: SCOPE.propertySlug,
      secure_online_payment_enabled: true
    }], { onConflict: "hotel_slug" })
    .select("hotel_slug")
    .single();

  assert.equal(result.error, null);
  assert.match(fake.calls[1].sql, /ON CONFLICT \("hotel_slug"\) DO UPDATE SET "secure_online_payment_enabled" = EXCLUDED\."secure_online_payment_enabled"/);
  assert.doesNotMatch(fake.calls[1].sql, /SET[^]*"tenant_id" = EXCLUDED/);
  assert.doesNotMatch(fake.calls[1].sql, /SET[^]*"property_id" = EXCLUDED/);
});

test("active table lookup returns null for a free table and the actual order for a busy table", async () => {
  const name = "get_staff_active_table_order";
  for (const order of [null, { id: 14, tableNumber: "T01", status: "preparing" }]) {
    const fake = createRunner([{ [name]: order }]);
    const client = createTenantMutationClient(SCOPE, { transactionRunner: fake.runner });
    const result = await client.rpc(name, { p_hotel_slug: SCOPE.propertySlug, p_table_number: " t01 " });
    assert.equal(result.error, null);
    assert.deepEqual(result.data, order);
    assert.equal(result.count, order ? 1 : 0);
    assert.deepEqual(fake.calls[0].context, { tenantId: SCOPE.tenantId, propertyId: SCOPE.propertyId });
  }
});

test("malformed or mismatched table lookup results cannot authorize a new order", async () => {
  const name = "get_staff_active_table_order";
  for (const rows of [[], [{}], [{ [name]: {} }], [{ [name]: { id: 14, tableNumber: "T02" } }],
    [{ [name]: null }, { [name]: null }]]) {
    const client = createTenantMutationClient(SCOPE, { transactionRunner: createRunner(rows).runner });
    const result = await client.rpc(name, { p_hotel_slug: SCOPE.propertySlug, p_table_number: "T01" });
    assert.equal(result.error.code, "ACTIVE_TABLE_RESULT_INVALID");
    assert.equal(result.data, null);
  }
});

test("add-items sends JSONB, unwraps round responses and rejects cross-order receipts", async () => {
  const name = "add_staff_items_to_active_order";
  const items = [{ name: "Coffee", qty: 1, price: 50 }];
  const order = { id: 80, hotel_slug: SCOPE.propertySlug };
  const round = { order_id: "80", hotel_slug: SCOPE.propertySlug, items };
  const args = { p_order_id: "80", p_hotel_slug: SCOPE.propertySlug, p_items: items };
  for (const payload of [{ ok: true, order, round }, { ok: false, code: "ORDER_VERSION_CONFLICT" },
    { ok: true, order, round: { ...round, order_id: "81" } }]) {
    const fake = createRunner([{ [name]: payload }]);
    const client = createTenantMutationClient(SCOPE, { transactionRunner: fake.runner });
    const result = await client.rpc(name, args);
    assert.equal(fake.calls[1].params[2], JSON.stringify(items));
    if (payload.round?.order_id === "81") assert.equal(result.error.code, "STAFF_ROUND_RESULT_INVALID");
    else assert.deepEqual(result.data, payload);
  }
  const fake = createRunner([round]);
  const client = createTenantMutationClient(SCOPE, { transactionRunner: fake.runner });
  await client.from("order_rounds").update({ items }).eq("order_id", "80").eq("row_version", 1).select("*");
  assert.equal(fake.calls[1].params[0], JSON.stringify(items));
});

test("QR edits bind item lists as JSONB without altering totals or unrelated RPC parameters", async () => {
  const items = [{ id: "tea", name: 'Tea, "large"', qty: 2, note: "No sugar" }];
  const totals = { total: 80 };
  for (const name of ["edit_secure_qr_submission", "correct_secure_qr_submission_staff"]) {
    const fake = createRunner([{ [name]: { ok: true } }]);
    const client = createTenantMutationClient(SCOPE, { transactionRunner: fake.runner });
    const result = await client.rpc(name, { p_items: items, p_totals: totals, p_expected_version: 1 });
    assert.equal(result.error, null);
    assert.deepEqual(fake.calls[1].params, [JSON.stringify(items), totals, 1]);
    assert.deepEqual(JSON.parse(fake.calls[1].params[0]), items);
    assert.equal(fake.calls[0].context.tenantId, SCOPE.tenantId);
  }
});

test("reviewed RPCs execute with named arguments inside the restricted transaction", async () => {
  const fake = createRunner([{ acknowledged_through_id: 42 }]);
  const client = createTenantMutationClient(SCOPE, { transactionRunner: fake.runner });
  const result = await client.rpc("acknowledge_notification_card", {
    p_hotel_slug: SCOPE.propertySlug,
    p_staff_id: "staff-test",
    p_card_key: "orders",
    p_acknowledged_through_id: 42
  });
  assert.equal(result.error, null);
  assert.equal(result.data[0].acknowledged_through_id, 42);
  assert.deepEqual(fake.calls[0].options, { readOnly: false });
  assert.match(fake.calls[1].sql, /^SELECT \* FROM public\."acknowledge_notification_card"\("p_hotel_slug" => \$1/);
  assert.throws(
    () => client.rpc("unreviewed_function", {}),
    { code: "TENANT_RPC_FORBIDDEN" }
  );
  assert.throws(
    () => client.rpc("acknowledge_notification_card", {
      p_hotel_slug: "the-food-garden"
    }),
    { code: "TENANT_RPC_SCOPE_CONFLICT" }
  );
});

test("room advance sends JSONB lines and returns one booking with its receipt on create and retry", async () => {
  const { buildAdvanceSummary, buildRoomAdvanceReceipt } = require("../utils/room-advance-payment");
  const name = "create_room_booking_with_advance";
  for (const lines of [
    [{ amount: 500, paymentMethod: "cash" }],
    [{ amount: 200, paymentMethod: "cash" }, { amount: 300, paymentMethod: "upi" }]
  ]) {
    const booking = { id: 29, hotel_slug: SCOPE.propertySlug, total_amount: 3000, advance_paid: 500, balance_amount: 2500 };
    const payments = lines.map((line, index) => ({
      id: index + 1, hotel_slug: SCOPE.propertySlug, booking_id: booking.id, amount: line.amount,
      payment_status: "paid", payment_method: line.paymentMethod, receipt_reference: "AR-" + index
    }));
    for (const idempotent of [false, true]) {
      const payload = { idempotent, booking, payments };
      const fake = createRunner([{ [name]: payload }]);
      const client = createTenantMutationClient(SCOPE, { transactionRunner: fake.runner });
      const { data, error } = await client.rpc(name, {
        p_hotel_slug: SCOPE.propertySlug, p_booking: booking, p_payments: lines,
        p_idempotency_key: "advance-test-key", p_actor_id: "test", p_actor_role: "owner"
      });
      assert.equal(error, null);
      assert.deepEqual(JSON.parse(fake.calls[1].params[2]), lines);
      assert.deepEqual(data, payload);
      const summary = buildAdvanceSummary(data);
      assert.equal(summary.paidAmount, 500);
      assert.equal(summary.balance, 2500);
      assert.equal(buildRoomAdvanceReceipt({ booking: data.booking, payment: data.payments[0] }).reference, "AR-0");
    }
  }
});

test("invalid advance response fails inside the transaction before commit", async () => {
  const name = "create_room_booking_with_advance";
  const booking = { id: 29, hotel_slug: SCOPE.propertySlug };
  for (const result of [null, { booking, payments: [] },
    { booking, payments: [{ booking_id: 30, hotel_slug: SCOPE.propertySlug }] },
    { booking, payments: [{ booking_id: 29, hotel_slug: "different-hotel" }] }]) {
    let committed = false;
    const client = createTenantMutationClient(SCOPE, { transactionRunner: async (_, work) => {
      const data = await work({ query: async () => ({ rows: [{ [name]: result }] }) });
      committed = true;
      return data;
    } });
    const reply = await client.rpc(name, { p_hotel_slug: SCOPE.propertySlug, p_payments: [{ amount: 500 }] });
    assert.equal(reply.error.code, "ROOM_ADVANCE_RESULT_INVALID");
    assert.equal(committed, false);
  }
});
