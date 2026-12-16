"use strict";
process.env.NODE_ENV="test";
process.env.SUPABASE_URL="https://staff-tests.invalid";
process.env.SUPABASE_SERVICE_ROLE_KEY=require("node:crypto").randomBytes(32).toString("hex");
process.env.JWT_SECRET=require("node:crypto").randomBytes(32).toString("hex");
const test=require("node:test"), assert=require("node:assert/strict");
const {profile,presets,valid,tasks}=require("../utils/staff-jobs");
const {getEffectivePermissions}=require("../utils/permissions");
const {enforceRoutePermission,resolveRoutePermission}=require("../middleware/enforce-route-permission");
const {requireStaffManagerAccess}=require("../middleware/require-staff-auth");
const {isNotificationCardAllowed}=require("../utils/notification-card-map");
function access(job,route,body={},rights=presets[job],restricted=false){
  const [method,path]=route.split(" ");
  const authPrincipal={principal_type:"hotel_staff",role:"staff",access_profile:{job,rights}};
  const req={authPrincipal,staffRole:"staff",method,originalUrl:"/api/staff/"+path,body};
  const res={status(){return this},json(){return false}};
  const permission=resolveRoutePermission(method,req.originalUrl);
  assert(permission,route);
  const next=()=>getEffectivePermissions(authPrincipal).has(permission);
  return enforceRoutePermission(req,res,()=>restricted ? requireStaffManagerAccess(req,res,next) : next());
}
for(const [job,rights] of Object.entries(presets)){
  test(job+" has only assigned tasks",()=>{
    assert(valid(job,rights));
    for(const route of ["GET me","POST logout","GET notifications/summary"])assert(access(job,route));
    for(const route of ["GET team","POST team","PATCH team/2","PUT payment-gateway","POST tables",
      "POST room-booking/bookings/1/combined-checkout","POST room-booking/bookings/1/refunds",
      "PUT food-order-bill/format","PATCH ordering-settings/payment-methods"]) {
      assert.equal(access(job,route,{},Object.keys(tasks)),false,route);
    }
    for(const [route,right] of Object.entries({"GET orders":"orders","POST orders":"take","POST orders/1/items":"take",
      "GET room-booking/rooms":"rooms","POST room-booking/bookings":"book","POST room-service-orders":"service",
      "GET support-requests":"support","GET reports/business":"reports","GET reservations":"reservations",
      "PATCH room-booking/bookings/1/status":"stays","PATCH orders/1/mark-billed":"bill",
      "PATCH orders/1/mark-family-paid":"collect","PATCH orders/1/mark-paid":"collect"})) {
      assert.equal(access(job,route,{},rights,["stays","bill","collect","reservations","reports"].includes(right)),rights.includes(right),route);
    }
    assert.equal(access(job,"PATCH orders/4/status",{status:"completed"}),false);
    assert.equal(access(job,"PATCH orders/4/status",{status:"cancelled"}),rights.includes("cancel"));
    assert.equal(access(job,"GET kds/orders"),rights.includes("serve")||rights.includes("prepare"));
    const grants=getEffectivePermissions({principal_type:"hotel_staff",role:"staff",access_profile:{job,rights}});
    assert.equal(grants.has("kds.prepare"),rights.includes("prepare"));
    assert.equal(grants.has("kds.serve"),rights.includes("serve"));
    assert.equal(grants.has("kds.override"),false);
    const ctx={rights,canUseFood:true,canUseRooms:true};
    assert.equal(isNotificationCardAllowed("website-room-bookings",ctx),rights.includes("rooms"));
    assert.equal(isNotificationCardAllowed("support",ctx),rights.includes("support"));
    assert.equal(isNotificationCardAllowed("staff-orders",ctx),rights.includes("orders")||rights.includes("prepare"));
  });
}
test("per-person changes override job, including shared payment and status permissions",()=>{
  assert(access("kitchen","PATCH orders/1/mark-billed",{},["orders","bill"],true));
  assert(!access("cashier","PATCH orders/1/mark-paid",{},["orders","bill"],true));
  assert(!access("manager","POST orders",{},["orders","cancel"]));
  assert(!access("waiter","GET kds/orders",{},["orders","take"]));
  assert(!valid("manager",["collect"]));
  assert(!valid("manager",["orders","orders"]));
  assert(!valid("manager",["orders","owner"]));
  assert(!valid("owner",["prepare"]));
});
test("existing employees migrate without new sensitive rights",()=>{
  for (const [old,job] of [["general","receptionist"],["kitchen","kitchen"],["expo","waiter"],["manager","manager"]]){
    const p=profile({role:"staff",kds_role:old});
    assert.equal(p.job,job);
    assert(!p.rights.some(key=>["reports","bill","collect","stays","reservations","cancel"].includes(key)));
  }
  assert.throws(()=>profile({role:"staff",access_profile:{job:"owner",rights:["orders"]}}));
});