"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {createStaffFoodRead} = require("../utils/staff-food-read");

const claims = {tenant_id:"one",property_id:"42"};
function request(slug = "grand") {
  return {url:"/api/staff/orders?range=recent",method:"GET",authSession:{},
    staffHotelSlug:slug,tenant:{id:"one"},property:{id:"42",slug}};
}

test("only a slug hint is shared and each order request sees a new feature result", async () => {
  let reads = 0;
  const food = createStaffFoodRead(async () => ++reads === 1);
  assert.equal(await food.read(request(),"grand"),true);
  const req = request();
  food.start(req,claims);
  await Promise.resolve();
  assert.equal(reads,2);
  assert.equal(await food.read(req,"grand"),false);
  assert.equal(reads,2);
  assert.equal(await food.read(request(),"grand"),false);
  assert.equal(reads,3);
});

test("stale slugs and different scopes cannot supply the current result", async () => {
  const calls = [];
  const food = createStaffFoodRead(async slug => { calls.push(slug); return slug; });
  await food.read(request(),"grand");
  const req = request("new-slug");
  food.start(req,claims);
  await Promise.resolve();
  assert.equal(await food.read(req,"new-slug"),"new-slug");
  assert.deepEqual(calls,["grand","grand","new-slug"]);
  food.start(request(),{...claims,tenant_id:"two"});
  food.start(request(),{...claims,property_id:"43"});
  food.start({...request(),url:"/api/staff/team"},claims);
  await Promise.resolve();
  assert.equal(calls.length,3);
  const different = request("new-slug");
  different.tenant.id = "two";
  food.start(different,claims);
  await Promise.resolve();
  await food.read(different,"new-slug");
  assert.equal(calls.length,5);
});

test("denied requests leave no unhandled rejection and a failed read cannot authorize", async () => {
  let ready = false;
  const food = createStaffFoodRead(async () => {
    if (ready) throw new Error("unavailable");
    return true;
  });
  await food.read(request(),"grand");
  ready = true;
  for (const [method,url] of [["GET","/api/staff/kds/orders"],["GET","/api/staff/tables/floor"],
    ["GET","/api/staff/room-booking/operations"],["GET","/api/staff/room-booking/rooms"],
    ["GET","/api/staff/room-booking/bookings"],["GET","/api/staff/support-requests"],["GET","/api/staff/orders/table-activity"],
    ["GET","/api/staff/orders/active-table"],["POST","/api/staff/orders"],["POST","/api/staff/orders/88/items"]]) {
    const req = {...request(),method,url};
    food.start({...req},claims);
    food.start(req,claims);
    await assert.rejects(food.read(req,"grand"),/unavailable/);
  }
});

test("booking reads require an explicit flag on this hotel's fresh feature row", async () => {
  const {bookingReadEnabled,fetchHotelFeatureConfig} = require("../utils/hotel-feature-settings");
  for (const flag of [true,false,null,undefined]) {
    const db = {from(){return this},select(){return this},eq(){return this},async maybeSingle(){
      return {data:{hotel_slug:"grand",enable_room_module:true,enable_room_booking:flag}};
    }};
    const config = await fetchHotelFeatureConfig(db,"grand");
    assert.equal(bookingReadEnabled(config,"grand"),flag===true);
    assert.equal(bookingReadEnabled(config,"another"),undefined);
    assert.equal(bookingReadEnabled({...config},"grand"),undefined);
  }
});
