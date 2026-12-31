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
  const req={authPrincipal,staffUser:{access:authPrincipal.access_profile},staffRole:"staff",method,originalUrl:"/api/staff/"+path,body};
  const res={status(){return this},json(){return false}};
  const permission=resolveRoutePermission(method,req.originalUrl);
  assert(permission,route);
  const next=()=>getEffectivePermissions(authPrincipal).has(permission);
  return enforceRoutePermission(req,res,()=>restricted ? requireStaffManagerAccess(req,res,next) : next());
}
for(const [job,rights] of Object.entries(presets)){
  test(job+" has only assigned tasks",()=>{
    assert.equal(access(job,"GET printing/orders"),rights.includes("orders"));
    assert.equal(access(job,"POST printing/board"),rights.includes("prepare")||rights.includes("serve"));
    assert.equal(access(job,"POST printing/settings"),false);
    assert.equal(access(job,"POST printing/counter"),rights.includes("bill"));
    assert(valid(job,rights));
    for(const route of ["GET me","POST logout","GET notifications/summary"])assert(access(job,route));
    for(const route of ["GET team","POST team","PATCH team/2","PUT payment-gateway","POST tables",
      "PUT room-checkout-bill/format","POST room-booking/bookings/1/refunds",
      "PUT food-order-bill/format","PATCH ordering-settings/payment-methods"]) {
      const all=Object.keys(tasks).filter(key=>!tasks[key][2] || tasks[key][2]===job);
      assert.equal(access(job,route,{},all),false,route);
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
test("only explicit individual receptionist grants unlock the matching room operations",()=>{
  for (const job of Object.keys(presets)) {
    for (const key of ["roomPay","roomCheckout"]) {
      assert(!presets[job].includes(key));
      assert(!valid(job,[key]));
      assert.equal(valid(job,["rooms",key]),job==="receptionist");
    }
  }
  for (const pay of [false,true]) for (const checkout of [false,true]) {
    const rights=["rooms",...(pay?["roomPay"]:[]),...(checkout?["roomCheckout"]:[])];
    const permitted=route=>access("receptionist",route,{},rights,true);
    assert.equal(permitted("POST room-booking/bookings/1/payments"),pay);
    assert.equal(permitted("POST room-booking/bookings/1/combined-checkout"),checkout);
    assert.equal(permitted("GET room-checkout-bill/bookings/1"),checkout);
    assert.equal(permitted("GET room-booking/bookings/1/checkout-summary"),checkout);
    for(const route of ["PATCH room-booking/bookings/1/status","POST room-booking/bookings/1/refunds",
      "PATCH orders/1/mark-paid","GET team","GET reports/business","PUT room-checkout-bill/format"]) {
      assert.equal(permitted(route),false,route);
    }
  }
});
test("checkout without collection can submit only a validated zero to the atomic finalizer",()=>{
  const resolve=require("../utils/room-combined-checkout-handler").resolveStaffCombinedCheckoutContext;
  const rights=["rooms","roomCheckout"];
  const req={staffTask:"roomCheckout",staffHotelSlug:"demo",staffRole:"staff",
    staffUser:{sub:"71",access:{job:"receptionist",rights}},validatedBody:{amount:0}};
  assert.deepEqual(resolve(req),{ok:true,hotelSlug:"demo",actorRole:"staff",actorUserId:"71"});
  for(const amount of [undefined,null,"0",0.01,100]) {
    req.validatedBody.amount=amount;
    assert.equal(resolve(req).status,403);
  }
  rights.push("roomPay");
  assert(resolve(req).ok);
  assert.equal(resolve({...req,staffPlan:{managed:true,capabilities:{pms:false}}}).status,403);
  assert.equal(resolve({...req,staffTask:"roomPay"}).status,403);
  rights.splice(1,1);
  assert.equal(resolve(req).status,403);
  assert(resolve({staffRole:"owner",staffCanViewManagerData:true,staffHotelSlug:"demo",validatedBody:{amount:100}}).ok);
});

test("checkout never reveals guest proof on a delegated bill or changes the original",()=>{
  const {projectCheckoutBill}=require("../utils/room-checkout-bill");
  const bill={guest:{name:"Guest",maskedId:"fixture"},total:100};
  const result=projectCheckoutBill({staffTask:"roomCheckout"},bill);
  assert.equal(result.guest.maskedId,"");
  assert.equal(result.total,100);
  assert.equal(projectCheckoutBill({staffRole:"owner"},bill).guest.maskedId,"fixture");
});

test("new ticket attribution reuses only the matched, scoped staff principal and exposes no session fields",async()=>{
  const {getOrderCreatedByStaffMap}=require("../utils/order-staff-attribution");
  const principal={principal_type:"hotel_staff",principal_id:"9",session_id:"session",tenant_id:"a",property_id:"4",
    hotel_slug:"grand",role:"staff",display_name:"Test waiter"};
  const saved={hotel_slug:"grand",tenant_id:"a",property_id:4,created_by_staff_id:9};
  const map=await getOrderCreatedByStaffMap(null,[saved],principal);
  assert.deepEqual(map.get("9"),{id:"9",hotelSlug:"grand",displayName:"Test waiter",role:"staff",isManager:false});
  let reads=0;
  const db={from(table){assert.equal(table,"hotel_staff_access");return {select:()=>({in:()=>{reads++;return {data:[]}}})}}};
  for (const override of [{hotel_slug:"other"},{tenant_id:"b"},{property_id:5},{created_by_staff_id:10}]) {
    assert.equal((await getOrderCreatedByStaffMap(db,[{...saved,...override}],principal)).size,0);
  }
  await getOrderCreatedByStaffMap(db,[saved,saved],principal);
  await getOrderCreatedByStaffMap(db,[saved]);
  await getOrderCreatedByStaffMap(db,[saved],{...principal,session_id:null});
  assert.equal(reads,7);
});
