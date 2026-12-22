"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../routes/staff.js"), "utf8");
const handler = source.slice(source.indexOf("async function updateStaffScopedRecordStatus("),
  source.indexOf('router.post("/login"'));

test("acknowledgement and resolution timestamp the scoped support row without changing other records", async () => {
  for (const [table, status] of [
    ["order_support_requests", "acknowledged"], ["order_support_requests", "resolved"],
    ["reservations", "confirmed"]
  ]) {
    const filters = {};
    let patch, response;
    const database = {
      from(name) { assert.equal(name, table); return this; },
      update(values) { patch = values; return this; },
      eq(key, value) { filters[key] = value; return this; },
      select() { return this; },
      maybeSingle() { return { data: patch }; }
    };
    const ctx = {
      supabase: {}, getStaffTenantMutationClient: async () => database,
      getAllowedStaffStatus: value => value
    };
    vm.runInNewContext(handler, ctx);
    const start = Date.now();
    await ctx.updateStaffScopedRecordStatus(
      { staffHotelSlug: "qa-hotel", params: { id: "42" }, body: { status, updated_at: "wrong", hotelSlug: "other" } },
      { json(value) { response = value; } },
      { table, responseKey: "record", buildResponse: value => value }
    );
    assert.equal(response.success, true);
    assert.deepEqual(filters, { id:"42", hotel_slug:"qa-hotel" });
    assert.equal(patch.status, status);
    if (table === "order_support_requests") {
      const time = Date.parse(response.record.updated_at);
      assert(time >= start && time <= Date.now());
      assert.deepEqual(Object.keys(patch).sort(), ["status", "updated_at"]);
    } else {
      assert.deepEqual(Object.keys(patch), ["status"]);
    }
  }
});
