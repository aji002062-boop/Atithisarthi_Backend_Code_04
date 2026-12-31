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
  const stats=[{value:"7"}];
  assert.deepEqual(apply({hero:{stats}},"website",{headline:"New"}),{hero:{stats,titleLine1:"New"}});
  const legacy={hero:{titleLine1:"Current",stats:{titleLine1:"Previous",stats}}};
  assert.equal(present(legacy,{website:true}).data.website.headline,"Current");
  assert.deepEqual(apply(legacy,"website",{tagline:"Updated"}),{tagline:"Updated"});
  assert.deepEqual(present(legacy,{profile:true}).data.website,undefined);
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
  const batch={rows:[{number:"101",adults:2,title:"",type:"",floor:"",rate:150000}]};
  // Identity binding and the owner-only gate precede any access to import rows or billing dates.
  for(const mode of ["different-property","staff","manager","kitchen"]){
    property=mode==="different-property"?2:1;
    role=mode==="different-property"?"owner":mode;
    assert.equal(await call("/room-import",batch,"POST"),403);
    assert.equal(await call("/booking-review",{},"POST"),403);
    assert.equal(await call("/term",undefined,"GET"),403);
  }
  property=1;role="owner";
  assert.equal(await call("/room-import",{...batch,propertyId:2},"POST"),400);
  assert.equal(await call("/settings",form),403);grant=true;
  assert.equal(await call("/settings",form),409);assert.equal(await call("/settings",{...form,propertyId:"2"}),400);
  assert.equal(await call("/sessions",{action:"revoke",id:randomUUID()},"POST"),404);
  property=2;assert.equal(await call("/settings",undefined,"GET"),403);property=1;role="staff";
  assert.equal(await call("/sessions",undefined,"GET"),403);assert.equal(await call("/pin",{},"POST"),403);
});

test("legacy owner sees only granted website fields and loses write access immediately on revocation",async t=>{
  const express=require("express"),app=express(),tenantId=randomUUID(),sid=randomUUID();
  let grant=false,eligible=true,writes=0;
  const profile={hero:{stats:{titleLine1:"Original",stats:[{value:"3"}]}},tagline:"Before",stamp:"1"};
  function auth(req,res,next){
    attachTenantRequestContext(req,{tenantId,propertyId:1,propertySlug:"demo",source:"staff_jwt_hotel"});
    req.staffRole="owner";req.staffHotelSlug="demo";
    req.staffPlan={allowed:true,managed:false,reason:"unmanaged",legacyWebsite:eligible};
    req.authSession={session_id:sid,version:1};
    req.authPrincipal={principal_id:"17",role:"owner",principal_type:"hotel_staff",tenant_id:tenantId,property_id:1,hotel_slug:"demo"};
    next();
  }
  const transaction=(_,work)=>work({query:async(sql,args)=>{
    assert.deepEqual(args.slice(0,3),[tenantId,"1","demo"]);
    if(sql.includes("saas_control.owner_settings")){
      assert.deepEqual(args.slice(3),[sid,1,"17",sql.includes("for update")]);
      return {rows:[{...profile,access:grant?{website:true}:null}]};
    }
    assert.match(sql,/^update public.hotel_profiles set hero=\$4,updated_at=/);
    writes++;profile.hero=args[3];profile.stamp="2";
    return {rowCount:1,rows:[{stamp:profile.stamp}]};
  }});
  app.use(express.json(),buildOwnerRouter({auth,transaction}));
  const server=app.listen(0,"127.0.0.1");
  t.after(()=>server.close());
  await require("node:events").once(server,"listening");
  const url="http://127.0.0.1:"+server.address().port+"/settings";
  const save=(section,changes)=>fetch(url,{method:"PATCH",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({section,stamp:profile.stamp,changes})});
  const denied=await fetch(url);
  assert.equal(denied.status,403);
  assert.match((await denied.json()).message,/administrator.*business permissions/i);
  assert.equal((await save("website",{headline:"Blocked"})).status,403);
  grant=true;
  const initial=await (await fetch(url)).json();
  assert.deepEqual(Object.keys(initial.data),["website"]);
  assert.equal(initial.data.website.headline,"Original");
  assert.equal((await save("profile",{name:"Other"})).status,403);
  assert.equal((await save("website",{headline:""})).status,200);
  assert.equal(profile.hero.titleLine1,"");assert.equal(profile.hero.stats.titleLine1,"");
  assert.deepEqual(profile.hero.stats.stats,[{value:"3"}]);
  assert.equal((await (await fetch(url)).json()).data.website.headline,"");
  eligible=false;assert.equal((await fetch(url)).status,403);
  eligible=true;grant=false;
  assert.equal((await save("website",{headline:"Revoked"})).status,403);
  assert.equal(writes,1);
});

async function ownerSessionApp(t){
  const express=require("express"),app=express(),tenantId=randomUUID();
  const sid=randomUUID(),lost=randomUUID(),other=randomUUID(),ended=randomUUID();
  const options={allowed:true,managed:false,reason:"unmanaged",slug:"hotel-sai-raj",property:"1",role:"owner",verified:true};
  const state={calls:[],audit:[],active:new Set([sid,lost,other])};
  function auth(req,res,next){
    attachTenantRequestContext(req,{tenantId,propertyId:options.property,propertySlug:options.slug,source:"staff_jwt_hotel"});
    req.staffRole=options.role;req.staffHotelSlug=options.slug;
    req.staffPlan={allowed:options.allowed,managed:options.managed,reason:options.reason,
      legacyWebsite:!options.managed && options.verified};
    req.authSession={session_id:sid,version:3};
    req.authPrincipal={principal_id:"17",role:options.role,principal_type:"hotel_staff",tenant_id:options.tenant||tenantId,
      property_id:options.boundProperty||options.property,hotel_slug:options.boundSlug||options.slug};
    next();
  }
  const transaction=(scope,work)=>work({query:async(sql,args)=>{
    assert.equal(scope.tenantId,tenantId);
    if(sql.includes("task4_record_auth_security_event")){
      state.audit.push(args);
      return {rows:[]};
    }
    // The verified binding permits checking owner grants, but this fixture
    // has no owner editing grant. The settings query must deny both methods.
    if(sql.includes("saas_control.owner_settings")){
      assert.deepEqual(args.slice(0,3),[tenantId,options.property,options.slug]);
      return {rows:[{access:null}]};
    }
    assert.match(sql,/saas_control\.owner_sessions/);
    assert.deepEqual(args.slice(0,3),[sid,3,"17"]);
    const [, , ,action,target]=args;
    state.calls.push([action,target]);
    if(options.stale)throw Object.assign(new Error("stale"),{code:"P0001"});
    if(action==="list")return {rows:[{result:[sid,lost,other,ended].map(id=>({
      active:state.active.has(id),current:id===sid,id,started:"2026-12-10",lastSeen:"2026-12-11",extra:"private"
    }))}]};
    if(action==="all"){state.active.clear();return {rows:[{result:true}]};}
    assert.equal(action,"revoke");
    return {rows:[{result:!options.race&&state.active.delete(target)}]};
  }});
  app.use(express.json(),buildOwnerRouter({auth,transaction}));
  const server=app.listen(0,"127.0.0.1");
  t.after(()=>server.close());
  await require("node:events").once(server,"listening");
  async function call(body,path="/sessions",method=body?"POST":"GET"){
    const r=await fetch("http://127.0.0.1:"+server.address().port+path,{
      method,headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    return {status:r.status,headers:r.headers,data:await r.json()};
  }
  return {call,options,state,sid,lost,other,ended,tenantId};
}

test("Sai Raj shows only live owner sessions and audits just the selected logout",async t=>{
  const {call,state,sid,lost,other,tenantId}=await ownerSessionApp(t);
  const list=await call();
  assert.equal(list.status,200);
  assert.match(list.headers.get("cache-control"),/no-store/);
  assert.equal(list.data.sessionsOnly,true);
  assert.equal(list.data.sessions.length,3);
  assert.deepEqual(Object.keys(list.data.sessions[0]).sort(),["active","current","lastSeen","started"]);
  assert.equal(list.data.sessions[1].id,lost);
  assert(!JSON.stringify(list.data).includes("private"));
  const result=await call({action:"revoke",id:lost});
  assert.equal(result.status,200);
  assert.equal(result.headers.get("set-cookie"),null);
  assert.deepEqual(state.active,new Set([sid,other]));
  assert.deepEqual(state.audit,[["session_revoke","17",lost,tenantId,"1",JSON.stringify({method:"revoke"})]]);
  assert.equal((await call({action:"revoke",id:lost})).status,404);
  assert.equal(state.audit.length,1);
  assert.equal((await call()).data.sessions.length,2);
});

test("legacy access excludes logout-all, PIN, settings and forged or stale session targets",async t=>{
  const {call,state,sid,lost,ended,options}=await ownerSessionApp(t);
  assert.equal((await call({action:"all"})).status,403);
  assert.equal((await call({},"/pin")).status,403);
  assert.equal((await call(undefined,"/settings")).status,403);
  assert.equal((await call({section:"website",stamp:"1",changes:{headline:"Denied"}},"/settings","PATCH")).status,403);
  for(const body of [{action:"revoke",id:lost,tenantId:randomUUID()},{action:"revoke"},{action:"revoke",id:"x"}])
    assert.equal((await call(body)).status,400);
  assert.deepEqual(state.calls,[]);
  for(const id of [sid,ended,randomUUID()])assert.equal((await call({action:"revoke",id})).status,404);
  assert(state.calls.every(([action])=>action==="list"));
  options.race=true;
  assert.equal((await call({action:"revoke",id:lost})).status,404);
  options.stale=true;
  assert.equal((await call()).status,403);
  assert.equal((await call({action:"revoke",id:lost})).status,403);
  assert.equal(state.active.size,3);
  assert.deepEqual(state.audit,[]);
});

test("owner endpoint fails closed for staff, denied plans, unknown legacy sites and mismatched scope",async t=>{
  const {call,state,options,lost}=await ownerSessionApp(t);
  const valid={...options};
  for(const changed of [{role:"staff"},{role:"manager"},{role:"kitchen"},{tenant:randomUUID()},
    {verified:false},{boundSlug:"another-hotel"},{boundProperty:"2"},{allowed:false},{managed:undefined},{reason:"tenant_restricted"}]){
    Object.assign(options,valid,{tenant:undefined,boundProperty:undefined,boundSlug:undefined},changed);
    assert.equal((await call(undefined,"/sessions?hotel=hotel-sai-raj")).status,403);
    assert.equal((await call({action:"revoke",id:lost})).status,403);
  }
  assert.equal(state.calls.length,0);
  assert.equal(state.active.size,3);
});

test("enrolled owners can manage their own devices without a specific property name or ID",async t=>{
  const {call,options,state,lost,sid,other}=await ownerSessionApp(t);
  Object.assign(options,{property:"275",slug:"second-property",verified:false});
  assert.equal((await call(undefined,"/sessions?legacyWebsite=true")).status,403);
  options.verified=true;
  assert.equal((await call()).data.sessionsOnly,true);
  assert.equal((await call({action:"all"})).status,403);
  assert.equal((await call({action:"revoke",id:lost})).status,200);
  assert.deepEqual(state.active,new Set([sid,other]));
  assert.equal(state.audit[0][4],"275");
});

test("managed owners keep history and existing security actions",async t=>{
  const {call,state,options}=await ownerSessionApp(t);
  Object.assign(options,{managed:true,reason:"entitled",slug:"managed-demo",property:"2"});
  const list=await call();
  assert.equal(list.data.sessions.length,4);
  assert.equal(list.data.sessionsOnly,undefined);
  assert.equal((await call({action:"all"})).status,200);
  assert.equal(state.active.size,0);
});
