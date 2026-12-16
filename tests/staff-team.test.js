"use strict";
process.env.NODE_ENV="test";
process.env.SUPABASE_URL="https://staff-tests.invalid";
process.env.SUPABASE_SERVICE_ROLE_KEY=require("node:crypto").randomBytes(32).toString("hex");
process.env.JWT_SECRET=require("node:crypto").randomBytes(32).toString("hex");
const test=require("node:test"), assert=require("node:assert/strict");
const {buildTeamRouter}=require("../routes/staff-team");
const {attachTenantRequestContext}=require("../utils/tenant-request-context");
const express=require("express"),bcrypt=require("bcryptjs");
const {resolveRoutePermission}=require("../middleware/enforce-route-permission");
const {hasPermission}=require("../utils/permissions");

test("owner directory: deny staff, cross-property edits, privilege escalation and unauthorized PIN operations",async t=>{
  const tenantId=require("node:crypto").randomUUID(), propertyId=1, propertySlug="demo";
  const ownerPin=String(require("node:crypto").randomInt(100000,999999));
  const pin_hash=await bcrypt.hash(ownerPin,4);
  let role="staff", commercialActive=true, writes=0;
  const app=express();
  const auth=(req,res,next)=>{
    attachTenantRequestContext(req,{tenantId,propertyId,propertySlug,source:"staff_jwt_hotel"});
    req.staffRole=role;
    req.staffCanViewManagerData=true;
    req.staffHotelSlug=propertySlug;
    req.staffPlan={managed:true,allowed:true,commercialActive,limits:{staff:2}};
    req.authSession={session_id:"1"};
    req.authPrincipal={principal_id:"1",principal_type:"hotel_staff",tenant_id:tenantId,property_id:propertyId,hotel_slug:propertySlug,role};
    next();
  };
  let digest;
  const client={async query(sql,values){
    assert.deepEqual(values.slice(0,3).map(String),[tenantId,"1",propertySlug]);
    if(sql.includes("select pin_hash"))return {rows:[{pin_hash}]};
    if(sql.includes("select id,is_active"))return {rows:values[3]==="2"?[{is_active:true}]:[]};
    if(sql.startsWith("insert")||sql.startsWith("update")){
      writes++;
      if(writes>1) throw new Error("TASK8_RESOURCE_LIMIT_REACHED");
      digest=values.at(-1);
      return {rowCount:1,rows:[{id:"2"}]};
    }
    return {rows:[{id:"1"}]};
  }};
  app.use(express.json(),buildTeamRouter({auth,transaction:(_,work)=>work(client)}));
  const server=app.listen(0,"127.0.0.1");
  t.after(()=>server.close());
  await require("node:events").once(server,"listening");
  async function send(status,data,id=""){
    const res=await fetch("http://127.0.0.1:"+server.address().port+"/"+id,{
      method:id?"PATCH":data?"POST":"GET",headers:{"Content-Type":"application/json"},body:JSON.stringify(data)});
    assert.equal(res.status,status);
    assert.match(res.headers.get("cache-control"),/no-store/);
    return res.json();
  }
  const input={displayName:"Test Person",access:{job:"waiter",rights:["orders","take","serve"]},department:"restaurant",ownerPin};
  const reset={action:"reset",ownerPin};
  for(const [method,suffix] of [["GET",""],["POST",""],["PATCH","/2"]]){
    const perm=resolveRoutePermission(method,"/api/staff/team"+suffix);
    assert.equal(perm,"settings.manage");
    assert.equal(hasPermission({principal_type:"hotel_staff",role:"staff",kds_role:"manager"},perm),false);
    assert.equal(hasPermission({principal_type:"hotel_staff",role:"owner"},perm),true);
  }
  await send(403);
  await send(403,reset,"2");
  role="owner";
  assert.equal((await send(200)).limit,2);
  commercialActive=false;
  await send(403,input);
  commercialActive=true;
  await send(400,{...input,role:"owner"});
  for(const access of [{job:"owner",rights:["orders"]},{job:"manager",rights:["settings.manage"]},
    {job:"cashier",rights:["collect"]},{job:"kitchen",rights:[]}]){
    await send(400,{action:"edit",displayName:input.displayName,department:input.department,access},"2");
  }
  await send(400,{...input,tenant_id:tenantId});
  await send(403,{...reset,ownerPin:"0000"},"2");
  await send(404,reset,"3");
  await send(409,{action:"activate",ownerPin},"2");
  assert.equal(writes,0);
  const result=await send(201,input);
  assert.match(result.issuedPin,/^\d{12}$/);
  assert.ok(await bcrypt.compare(result.issuedPin,digest));
  assert.equal((await send(200)).issuedPin,undefined);
  await send(409,input);
});
