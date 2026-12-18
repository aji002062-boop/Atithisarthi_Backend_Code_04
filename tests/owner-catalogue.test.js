"use strict";
process.env.NODE_ENV="test";
process.env.SUPABASE_URL="https://staff-tests.invalid";
process.env.SUPABASE_SERVICE_ROLE_KEY=require("node:crypto").randomBytes(32).toString("hex");
process.env.JWT_SECRET=require("node:crypto").randomBytes(32).toString("hex");
const test=require("node:test"),assert=require("node:assert/strict");
const {buildCatalogueRouter,checkRules,parse,mutate}=require("../routes/staff-catalogue");
const {operations}=require("../saas/protocol");
const {attachTenantRequestContext}=require("../utils/tenant-request-context");
const {resolveRoutePermission}=require("../middleware/enforce-route-permission");
const tenantId=require("node:crypto").randomUUID();
const item={name:"Test dish",category:"food",image:"",alt:"",position:0,active:true,description:"",price:5.25,badge:"",tag:""};
const combo={...item,children:[{key:"a",quantity:1},{key:"b",quantity:2}],startDate:null,endDate:null,startTime:null,endTime:null};
test("founder quotas are strictly typed and independent",()=>{
  const rules=Object.fromEntries(["items","categories","combos","gallery","rooms","staff"].map(key=>[key,{enabled:true,limit:1}]));
  const payload={tenantId,state:"approved_for_test",revision:1,reason:"Set capacity",release:{action:"permissions",propertyId:"1",rules}};
  const valid=()=>operations["lifecycle.transition"].safeParse(payload).success;
  assert(valid());rules.rooms.limit=null;assert(valid());
  rules.gallery.limit=null;assert(!valid());rules.gallery.limit=0;assert(valid());
  rules.items.limit=-1;assert(!valid());rules.items.limit=1;rules.staff.enabled="true";assert(!valid());
});
test("limits block additions, allow edits at full capacity and deny all writes on revocation",()=>{
  const rules={items:{allowed:true,used:3,effective:2},combos:{allowed:true,used:0,effective:1}};
  assert.throws(()=>checkRules(rules,"items",true),{catalogueStatus:409});
  checkRules(rules,"combos",true);checkRules(rules,"items",false);
  rules.items.allowed=false;assert.throws(()=>checkRules(rules,"items",false),{catalogueStatus:403});
});
test("owner editor denies unsafe links, client scope overrides, fractional paise, duplicate and invalid combo rows",()=>{
  assert(parse("combos","POST",combo).success);
  for(const extra of [{image:"javascript:void(0)"},{image:"//site.invalid"},{propertyId:9},{price:0.003},{children:[combo.children[0],combo.children[0]]},{startDate:"2026-02-30"},{startTime:"13:00"}]){
    assert(!parse("combos","POST",{...combo,...extra}).success);
  }
  assert(!parse("gallery","DELETE",{}).success);
});
test("combo validation checks that both ingredients are single dishes in the same property before insert",async()=>{
  const keys=[tenantId,"1","sample"];
  const db={query:async(sql,args)=>{
    assert.deepEqual(args.slice(0,3),keys);assert.match(sql,/tenant_id=\$1 and property_id=\$2 and hotel_slug=\$3/);
    if(sql.includes("menu_categories"))return {rows:[{is_active:true}]};
    assert.match(sql,/item_type is distinct from 'combo'/);return {rowCount:1};
  }};
  await assert.rejects(mutate(db,keys,"combos",null,combo,"POST",{}),{catalogueStatus:409});
});
test("catalogue requires the owner, matching tenancy, an active plan and a current server grant",async t=>{
  const express=require("express"),app=express();
  let role="staff",property=1,enabled=false,commercialActive=true;
  const auth=(req,res,next)=>{
    attachTenantRequestContext(req,{tenantId,propertyId:1,propertySlug:"demo",source:"staff_jwt_hotel"});
    req.staffRole=role;req.staffHotelSlug="demo";req.authSession={session_id:"fixture"};
    req.authPrincipal={role,principal_type:"hotel_staff",tenant_id:tenantId,property_id:property,hotel_slug:"demo"};
    req.staffPlan={allowed:true,managed:true,commercialActive,capabilities:{pos:true}};
    next();
  };
  const transaction=(_,work)=>work({query:async sql=>{
    assert.match(sql,/saas_control.owner_resources/);
    return {rows:[{limits:{items:{allowed:enabled,used:2,effective:2}}}]};
  }});
  app.use(express.json(),buildCatalogueRouter({auth,transaction}));
  const server=app.listen(0,"127.0.0.1");t.after(()=>server.close());
  await require("node:events").once(server,"listening");
  const post=async code=>assert.equal((await fetch("http://127.0.0.1:"+server.address().port+"/items",{
    method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(item)})).status,code);
  await post(403);role="owner";await post(403);enabled=true;property=2;await post(403);
  property=1;commercialActive=false;await post(403);commercialActive=true;await post(409);
  enabled=false;await post(403);
  assert.equal(resolveRoutePermission("DELETE","/api/staff/catalogue/items/5"),"settings.manage");
});
