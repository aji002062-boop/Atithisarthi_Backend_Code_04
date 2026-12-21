"use strict";
process.env.NODE_ENV="test";
process.env.SUPABASE_URL="https://staff-tests.invalid";
process.env.SUPABASE_SERVICE_ROLE_KEY=require("node:crypto").randomBytes(32).toString("hex");
process.env.JWT_SECRET=require("node:crypto").randomBytes(32).toString("hex");
const test=require("node:test"),assert=require("node:assert/strict");
const {operations}=require("../saas/protocol");
const {buildPromotionRouter,schemas}=require("../routes/staff-promotions");
const {attachTenantRequestContext}=require("../utils/tenant-request-context");
const {resolveRoutePermission}=require("../middleware/enforce-route-permission");
const tenantId=require("node:crypto").randomUUID();
const draft={title:"Test offer",description:"",active:false,priority:0,ctaText:"",ctaLink:"",imageUrl:"",
  displayMode:"once_per_session",startAt:null,endAt:null};
test("release commands bind to a property, forbid public overrides and reject ambiguous section order",()=>{
  const check=release=>operations["lifecycle.transition"].safeParse({tenantId,revision:2,
    state:"approved_for_test",reason:"Check the website",release}).success;
  const order=["menu","rooms","about","contact","gallery","testimonials","reservation","events"];
  const site={brand:"",tagline:"",headline:"",layout:"split",colors:{primary:"#112233"},
    sections:{order,...Object.fromEntries(order.map(k=>[k,true]))}};
  const setup={propertyId:"1",action:"website",site};
  assert(check(setup));
  assert(check({propertyId:"1",action:"restore"}));
  const styled=options=>check({...setup,site:{...site,options}});
  assert(styled({"buttons.preset":"crisp","layout.containerPreset":"wide","content.navLabels.rooms":"Suites","aiAssistant.enabled":false}));
  assert(!styled({"payment.deliveryCharge":"500"}));
  assert(!styled({"radius.small":"12px;background:url(any)"}));
  assert(!check({...setup,productionActivation:true}));
  assert(!check({action:"publish"}));
  assert(!check({action:"promotions",allow:"true",propertyId:"1"}));
  assert(!check({...setup,site:{...site,colors:{primary:"url(foo)"}}}));
  order[0]="contact";
  assert(!check(setup));
});
test("offers reject unsafe URLs, scoped identifiers and invalid schedules",()=>{
  for (const change of [{hotelSlug:"other"},{ctaText:"Go",ctaLink:"//invalid.test"},
    {imageUrl:"javascript:void(0)"},{startAt:"2026-10-12T01:00:00Z",endAt:"2026-09-10T01:00:00Z"}]) {
    assert(!schemas.POST.safeParse({...draft,...change}).success);
  }
  assert(schemas.POST.safeParse(draft).success);
  assert.equal(resolveRoutePermission("PATCH","/api/staff/promotions/42"),"content.manage");
});
test("promotions require owner, correct scope, active website entitlement and current grant",async t=>{
  const express=require("express"),app=express();
  let role="staff",property=1,website=true,approved=false,active=true,accesses=0,legacy=false;
  function auth(req,res,next){
    attachTenantRequestContext(req,{tenantId,propertyId:1,propertySlug:"demo",source:"staff_jwt_hotel"});
    req.staffRole=role;req.staffHotelSlug="demo";req.authSession={session_id:"fixture"};
    req.authPrincipal={role,principal_type:"hotel_staff",tenant_id:tenantId,property_id:property,hotel_slug:"demo"};
    req.staffPlan=legacy?{allowed:true,managed:false,legacyWebsite:true}:
      {allowed:true,managed:true,commercialActive:active,capabilities:{website}};
    next();
  }
  const transaction=(_,work)=>work({query:async(sql,args)=>{
    if (sql.includes("promotion_access"))return {rows:[{allowed:approved}]};
    assert.deepEqual(args.slice(0,3).map(String),[tenantId,"1","demo"]);
    accesses++;
    if (sql.startsWith("delete")) { assert.match(sql,/is_active is false/); return {rowCount:0}; }
    return {rows:[]};
  }});
  app.use(express.json(),buildPromotionRouter({auth,transaction}));
  const server=app.listen(0,"127.0.0.1");
  t.after(()=>server.close());
  await require("node:events").once(server,"listening");
  const url="http://127.0.0.1:"+server.address().port+"/";
  const get=async expected=>assert.equal((await fetch(url)).status,expected);
  await get(403);role="owner";await get(403);approved=true;website=false;await get(403);website=true;
  property=2;await get(403);property=1;active=false;await get(403);active=true;
  assert.equal(accesses,0);await get(200);
  const res=await fetch(url+"9",{method:"DELETE",headers:{"Content-Type":"application/json"},body:'{"stamp":"stale"}'});
  assert.equal(res.status,409);
  approved=false;await get(403);assert.equal(accesses,2);
  legacy=true;
  const denied=await fetch(url);
  assert.equal(denied.status,403);
  assert.match((await denied.json()).message,/administrator.*website promotions/i);
  approved=true;await get(200);
  property=2;await get(403);property=1;role="staff";await get(403);
  role="owner";approved=false;await get(403);
  assert.equal(accesses,3);
});
