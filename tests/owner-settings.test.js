"use strict";
process.env.NODE_ENV="test";
process.env.SUPABASE_URL="https://staff-tests.invalid";
process.env.SUPABASE_SERVICE_ROLE_KEY=require("node:crypto").randomBytes(32).toString("hex");
process.env.JWT_SECRET=require("node:crypto").randomBytes(32).toString("hex");
const {test}=require("node:test"),assert=require("node:assert/strict");
const {randomUUID}=require("node:crypto");
const {accepting,orderError}=require("../utils/business-hours");
const {buildOwnerRouter,strongPin}=require("../routes/staff-owner");
const {apply,present,models}=require("../routes/owner-settings");
const {attachTenantRequestContext}=require("../utils/tenant-request-context");
const {operationForRequest}=require("../saas/entitlements");
const {resolveRoutePermission}=require("../middleware/enforce-route-permission");
const {getEffectivePermissions}=require("../utils/permissions");
test("weekly hours include previous day overnight, exact cutoff, closure and reopening",()=>{
  const week=Array.from({length:7},(_,i)=>({open:"20:00",close:"02:00",closed:i!==6}));
  const hours={zone:"Asia/Kolkata",week,closed:false},theme={business:{hours}};
  const at=utc=>accepting(theme,new Date(utc));
  assert(at("2026-12-20T14:30Z"));assert(at("2026-12-20T20:29Z"));assert(!at("2026-12-20T20:30Z"));
  assert(!at("2026-12-21T15:20Z"));hours.closed=true;assert(!at("2026-12-20T16:15Z"));
  hours.closed=false;assert(at("2026-12-20T16:15Z"));
  theme.business.restaurant={open:"21:00",close:"23:00"};assert(!at("2026-12-20T14:30Z"));
});
test("guest order restrictions cover minimum, postal codes, delivery switches and dine-in",()=>{
  const restaurant={minimum:100,areas:["411001"]},t={business:{restaurant}};
  assert(orderError(t,99,true));assert.equal(orderError(t,100,true),"");
  assert(orderError(t,101,false,"411002"));assert.equal(orderError(t,101,false,"Example Rd 411001"),"");
  restaurant.delivery=false;assert(orderError(t,101,false,"411001"));restaurant.accepting=false;assert(orderError(t,105,true));
  assert.equal(orderError({},1,false),"");
});
test("strict field changes preserve existing payment data, unrelated columns and theme",()=>{
  for(const [key,changes] of [["profile",{role:"owner"}],["website",{logo:"abc"}],["profile",{map:"https://www.google.com.evil/maps"}],
    ["profile",{phone:"abc"}],["restaurant",{charge:1.001}],["hours",{zone:"Invalid/Region"}],["hours",{week:[]}],
    ["hotel",{checkIn:"24:00"}],["website",{headline:"<img>"}],["profile",{is_active:true}]]){
    assert(!models[key].safeParse(changes).success);
  }
  const row={theme:{payment:{upiDiscountPercent:3},hero:{layoutVariant:"split"}},owner_upi_id:"private"};
  const patch=apply(row,"restaurant",{charge:50});
  assert.deepEqual(patch.theme.payment,{upiDiscountPercent:3,deliveryCharge:50});
  assert.equal(patch.theme.hero.layoutVariant,"split");assert.equal(row.theme.payment.deliveryCharge,undefined);
  const result=present(row,{website:true});assert.deepEqual(Object.keys(result.data),["website"]);
  assert(!JSON.stringify(result).includes("private"));
});
test("owner PIN rejects weak credentials, shared staff grants do not include configuration",()=>{
  for(const pin of ["123456","12345678","000000","999999999","456789","12341234","234","abc987","987654321","555555123456"]){
    assert(!strongPin.safeParse(pin).success);
  }
  assert(strongPin.safeParse("40697385").success);
  for(const role of ["general","manager","kitchen","expo"]){
    const perms=getEffectivePermissions({role:"staff",kds_role:role,principal_type:"hotel_staff"});
    for(const part of ["sessions","pin"]){
      const path="/api/staff/owner/"+part;
      assert(!perms.has(resolveRoutePermission("POST",path)));
      assert.equal(operationForRequest({method:"POST",originalUrl:path}),"security");
    }
  }
});
test("the full manager preset grants no owner settings or credential permissions",()=>{
  const {presets}=require("../utils/staff-jobs");
  const grants=getEffectivePermissions({role:"staff",principal_type:"hotel_staff",access_profile:{job:"manager",rights:presets.manager}});
  assert(grants.has("reports.read"));
  for(const [method,path] of [["GET","settings"],["PATCH","settings"],["POST","pin"],["POST","sessions"],["GET","sessions"]]){
    const permission=resolveRoutePermission(method,"/api/staff/owner/"+path);
    assert.equal(permission,"settings.manage");
    assert(!grants.has(permission));
  }
});
test("security continuity passes the managed decision to owner handlers without requiring commercial access",async()=>{
  const req={method:"POST",originalUrl:"/api/staff/owner/pin",tenant:{id:"t"},property:{id:"1"},authSession:{},
    authPrincipal:{role:"owner",principal_type:"hotel_staff",tenant_id:"t",property_id:"1"}};
  const decision={allowed:true,managed:true};
  const guard=require("../saas/entitlements").createStaffEntitlementGuard({
    config:()=>({entitlementEnforcementEnabled:true}),store:{canUse:()=>decision}});
  assert.equal(await guard(req,{},()=>true),true);assert.equal(req.staffPlan,decision);
});
test("HTTP settings and sessions deny stale, foreign, over-posted and non-owner requests",async t=>{
  const express=require("express"),app=express(),tenantId=randomUUID(),sid=randomUUID();
  let role="owner",property=1,grant=false;
  function auth(req,res,next){
    attachTenantRequestContext(req,{tenantId,propertyId:1,propertySlug:"demo",source:"staff_jwt_hotel"});
    req.staffRole=role;req.staffHotelSlug="demo";req.staffPlan={allowed:true,managed:true};
    req.authSession={session_id:sid,version:1};
    req.authPrincipal={principal_id:"17",role,principal_type:"hotel_staff",tenant_id:tenantId,property_id:property,hotel_slug:"demo"};
    next();
  }
  const transaction=(s,work)=>work({query:async(sql,params)=>{
    assert.equal(s.tenantId,tenantId);assert.equal(s.actor,"17");
    if(sql.includes("owner_sessions"))return {rows:[{result:false}]};
    assert.deepEqual(params.slice(0,3),[tenantId,"1","demo"]);
    return {rows:[{stamp:"2",access:{profile:grant}}]};
  }});
  app.use(express.json(),buildOwnerRouter({auth,transaction}));
  const server=app.listen(0,"127.0.0.1");t.after(()=>server.close());await require("node:events").once(server,"listening");
  const call=(path,body,method="PATCH")=>fetch("http://127.0.0.1:"+server.address().port+path,{
    method,headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}).then(r=>r.status);
  const form={stamp:"1",section:"profile",changes:{name:"Test"}};
  assert.equal(await call("/settings",form),403);grant=true;
  assert.equal(await call("/settings",form),409);assert.equal(await call("/settings",{...form,propertyId:"2"}),400);
  assert.equal(await call("/sessions",{action:"revoke",id:randomUUID()},"POST"),404);
  property=2;assert.equal(await call("/settings",undefined,"GET"),403);property=1;role="staff";
  assert.equal(await call("/sessions",undefined,"GET"),403);assert.equal(await call("/pin",{},"POST"),403);
});
