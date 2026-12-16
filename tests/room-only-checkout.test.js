"use strict";
process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = "https://checkout-tests.invalid";
process.env.SUPABASE_SERVICE_ROLE_KEY = require("node:crypto").randomBytes(32).toString("base64url");
process.env.JWT_SECRET = require("node:crypto").randomBytes(32).toString("base64url");
const test = require("node:test");
const assert = require("node:assert/strict");
const {roomOnlyEligible,createCheckoutGuard} = require("../saas/room-only-checkout");
const {projectFeatures} = require("../saas/entitlements");
const plan = {allowed:true,managed:true,commercialActive:true,capabilities:{pms:true,pos:false}};
const features = {hotelSlug:"demo",enableFoodModule:false,enableRoomModule:true,enableRoomService:false,enableCombinedBilling:false};

test("room-only checkout requires both a PMS-only plan and a hotel-only property",()=>{
  assert.equal(roomOnlyEligible(features,plan),true);
  for(const key of ["allowed","managed","commercialActive"])assert.equal(roomOnlyEligible(features,{...plan,[key]:false}),false);
  for(const capabilities of [{},{pms:false,pos:false},{pms:true,pos:true}])assert.equal(roomOnlyEligible(features,{...plan,capabilities}),false);
  for(const key of ["enableFoodModule","enableRoomService","enableCombinedBilling"])assert.equal(roomOnlyEligible({...features,[key]:true},plan),false);
  assert.equal(projectFeatures(features,plan).canFinalizeRoomOnly,true);
  assert.equal(projectFeatures(features,plan).canUseCombinedBilling,false);
  assert.equal(projectFeatures({...features,enableFoodModule:true},plan).canFinalizeRoomOnly,false);
});

test("owner guard uses the existing tenant client and rejects linked orders or failed lookups",async()=>{
  const filters={};
  let result={data:[]};
  const db={from(t){assert.equal(t,"orders");return this},select(c){assert.equal(c,"id");return this},eq(k,v){filters[k]=v;return this},limit(n){assert.equal(n,1);return result}};
  const req={params:{id:"57"},staffRole:"owner",staffHotelSlug:"demo",hotelFeatureConfig:features,staffPlan:plan,tenantMutationDatabase:db};
  const run=(overrides={},atomic=true)=>createCheckoutGuard(()=>"original",()=>atomic)({...req,...overrides},{status(code){return {json(){return code}}}},()=>"ok");
  assert.equal(await run(),"ok");
  assert.deepEqual(filters,{hotel_slug:"demo",room_booking_id:"57"});
  assert.equal(await run({staffRole:"staff"}),"original");
  const desk={staffRole:"staff",staffTask:"roomCheckout",
    staffUser:{access:{job:"receptionist",rights:["rooms","roomCheckout"]}}};
  assert.equal(await run(desk),"ok");
  assert.equal(await run(desk,false),403);
  assert.equal(await run({},false),"original");
  assert.equal(await run({staffPlan:null}),"original");
  assert.equal(await run({staffHotelSlug:"other"}),403);
  assert.equal(await run({tenantMutationDatabase:null}),403);
  result={data:[{id:8}]};assert.equal(await run(),409);assert.equal(await run(desk),409);
  result={error:new Error("offline")};assert.equal(await run(),503);
});
