"use strict";
process.env.NODE_ENV="test";
process.env.SUPABASE_URL="https://staff-operations.invalid";
process.env.SUPABASE_SERVICE_ROLE_KEY=require("node:crypto").randomBytes(32).toString("hex");
process.env.JWT_SECRET=require("node:crypto").randomBytes(32).toString("hex");
const test = require("node:test");
const assert = require("node:assert/strict");
const {parseCommand} = require("../saas/protocol");
const {checkInIssue} = require("../saas/room-only-checkout");
const {buildStaffOrderingDisabledPayload} = require("../utils/hotel-ordering-settings");
test("approval and its proof have the same strict private configuration",()=>{
  const settings={roomBooking:true,staffOrdering:true,roomService:true,combinedBilling:true,
    foodReports:true,roomReports:true,combinedReports:true};
  const payload={state:"approved_for_test",tenantId:require("node:crypto").randomUUID(),reason:"Review setup",
    operations:{propertyId:"16",etag:"a".repeat(64),settings},revision:1};
  const op={operation:"lifecycle.transition",payload};
  const command=()=>parseCommand({...op,idempotencyKey:"ops-save-1"});
  assert.deepEqual(command().payload,parseCommand({...op,password:"fixture-password"},{stepup:true}).payload);
  for (const invalid of [{isActive:true},{customerOrdering:true},{roomBooking:1},{staffOrdering:"false"},{publicActivation:true}]) {
    payload.operations.settings={...settings,...invalid};
    assert.throws(command);
  }
  payload.operations.settings=settings;
  payload.state="suspended";
  assert.throws(command);
});
test("managed check-in requires a working route to settlement",()=>{
  const plan={managed:true,allowed:true,commercialActive:true,capabilities:{pms:true,pos:true}};
  const hotel={enableRoomModule:true,enableFoodModule:true,enableRoomBooking:true,enableRoomService:true,enableCombinedBilling:true};
  assert.equal(checkInIssue(hotel,plan,true),null);
  assert.match(checkInIssue({...hotel,enableRoomService:false},plan,true),/Room Service/);
  assert.match(checkInIssue(hotel,plan,false),/checkout/);
  assert.match(checkInIssue({...hotel,enableRoomBooking:false},plan,true),/Room Booking/);
  assert.equal(checkInIssue({...hotel,enableFoodModule:false,enableRoomService:false,enableCombinedBilling:false},
    {...plan,capabilities:{pms:true,pos:false}},true),null);
  assert.equal(checkInIssue({},null,false),null);
});
test("guest copy never becomes the staff refusal",()=>{
  const response=buildStaffOrderingDisabledPayload({disabledTitle:"Visit the restaurant",disabledMessage:"Contact us"});
  assert.equal(response.code,"STAFF_ORDERING_DISABLED");
  assert.match(response.message,/Staff Ordering/);
  assert.doesNotMatch(response.message,/Contact us/);
});
