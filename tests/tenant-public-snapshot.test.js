require("./fixtures/isolated-env.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const db = require("../utils/tenant-database");
const scope = {tenantId:"ce77cfbd-40ea-4257-b78f-756ef5a0ec56", propertyId:"1", propertySlug:"example"};

test("public menu uses a single restricted projection preserving order and eligibility", async t => {
  const calls = [];
  t.mock.method(db,"readTenantSnapshot", async (ctx,slug,sql) => {
    calls.push(db.staffSnapshotSql(ctx,slug,sql,[],2000));
    return {rows:[{groups:[
      [{item_id:"b"},{item_id:"a"}],
      [{category_key:"cold",name:"Cold",website_enabled:false},{category_key:"hot",name:"Hot"}]
    ]}]};
  });
  const {fetchTenantPublicMenuData} = require("../utils/tenant-public-menu");
  await assert.rejects(fetchTenantPublicMenuData(scope,"different"), {code:"TENANT_PUBLIC_HOTEL_SCOPE_CONFLICT"});
  const data = await fetchTenantPublicMenuData(scope,"example");
  assert.deepEqual(data.menuItems.map(item=>item.item_id),["b","a"]);
  assert.deepEqual(data.categoryResult.categories.map(c=>c.category_key),["hot"]);
  assert.equal(calls.length,1);
  assert.match(calls[0],/^BEGIN READ ONLY/);
  assert.equal(calls[0].match(/hotel_slug = 'example'/g).length,2);
  assert.match(calls[0],/item.is_archived = false/);
  assert.match(calls[0],/COMMIT$/);
});

test("table snapshot preserves hotel, ID and operating restrictions and legacy fallback",async () => {
  const {resolveTableForOrder} = require("../utils/restaurant-tables");
  const rows = [{id:1,hotel_slug:"other",table_code:"A"},
    {id:2,hotel_slug:"example",table_code:"A",is_active:false},
    {id:3,hotel_slug:"example",table_code:"B",is_active:true}];
  const resolve = (tableNumber,restaurantTableId,enforceTableMaster=true) => resolveTableForOrder({
    hotelSlug:"example",tableNumber,restaurantTableId,orderingSettings:{enforceTableMaster},tableRows:rows
  });
  assert.equal((await resolve("A","1")).code,"TABLE_NOT_CONFIGURED");
  assert.equal((await resolve("A")).code,"TABLE_NOT_OPERATIONAL");
  assert.equal((await resolve("b")).restaurantTableId,3);
  assert.equal((await resolve("C","",false)).legacy,true);
  assert.equal((await resolve("C")).ok,false);
});
