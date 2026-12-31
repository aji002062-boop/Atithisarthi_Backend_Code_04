"use strict";
process.env.NODE_ENV="test";
process.env.SUPABASE_URL="https://authorization.invalid";
const {randomUUID}=require("node:crypto");
process.env.JWT_SECRET=randomUUID();
process.env.SUPABASE_SERVICE_ROLE_KEY=randomUUID();
const test=require("node:test"),assert=require("node:assert/strict");
const jobs=require("../utils/staff-jobs");
const {getEffectivePermissions}=require("../utils/permissions");
const {enforceRoutePermission}=require("../middleware/enforce-route-permission");
const {parseCommand}=require("../saas/protocol");
const base={role:"staff",principal_type:"hotel_staff",access_profile:{job:"manager",rights:["orders","take","reports"]}};
const principal=(role={},rules={},job="manager")=>({...base,staff_rules:{role,member:{job,rules}}});
const grant=(user,method,path,body)=>enforceRoutePermission({authPrincipal:user,method,originalUrl:"/api/staff/"+path,body},
  {status(n){assert.equal(n,403);return this;},json(){return false;}},()=>true);

test("property and personal decisions applied to every assignable job and task",()=>{
  for(const [job,rights] of Object.entries(jobs.presets)){
    const entry={role:"staff",access_profile:{job,rights}};
    const tasks=Object.keys(jobs.tasks).filter(k=>!jobs.tasks[k][2]||jobs.tasks[k][2]===job);
    const all=Object.fromEntries(tasks.map(k=>[k,true]));
    const scope=(role,individual={})=>jobs.profile({...entry,staff_rules:{role,member:{job,rules:individual}}}).rights;
    assert.deepEqual(new Set(scope({})),new Set(rights));
    assert.deepEqual(scope(all),tasks);
    for(const key of tasks){
      assert.ok(!scope({...all,[key]:false},{[key]:true}).includes(key));
      assert.ok(!scope(all,{[key]:false}).includes(key));
      assert.ok(scope(all,{[key]:true}).includes(key));
    }
    assert.equal(scope({roomPay:true}).includes("roomPay"),job==="receptionist");
    assert.equal(jobs.profile({...entry,role:"owner",staff_rules:{role:all,member:{}}}),null);
  }
});
test("disabled parents stop writes, KDS, reports, offline, split collection and stale grants",()=>{
  const blocked=principal({orders:false,reports:false},{orders:true,take:true,collect:true,bill:true,reports:true});
  assert.deepEqual(jobs.profile(blocked).rights,[]);
  assert.ok(grant(blocked,"POST","logout"));
  assert.ok(grant(blocked,"GET","me"));
  for(const [method,path] of [["GET","orders"],["POST","orders"],["POST","orders/offline"],
    ["GET","reports/business"],["GET","orders-reports"],["GET","kds/orders"],["POST","operations/checks"],
    ["POST","cashier/shifts"],["PATCH","orders/1/mark-paid"],["PATCH","orders/1/mark-billed"]]){
    assert.equal(grant(blocked,method,path),false,path);
  }
  const cashier=principal({bill:true,collect:true});
  assert.ok(grant(cashier,"POST","cashier/shifts"));
  assert.equal(grant(principal({bill:true,collect:true},{bill:false}),"POST","cashier/shifts"),false);
  assert.equal(grant(principal({},{bill:true,collect:true},"cashier"),"POST","cashier/shifts"),false);
  const all=principal(Object.fromEntries(Object.keys(jobs.tasks).map(k=>[k,true])));
  for(const [method,path] of [["GET","team"],["POST","owner/sessions"],["GET","owner/settings"],
   ["POST","payment-gateway/refund"],["PUT","payment-gateway"],["POST","owner/room-import"]]){
    assert.equal(grant(all,method,path),false,path);
  }
  assert.ok(!getEffectivePermissions(all).has("kds.override"));
  assert.ok(!jobs.profile(all).rights.includes("roomPay"));
  assert.ok(!jobs.profile(all).rights.includes("roomCheckout"));
  assert.throws(()=>jobs.profile({...base,staff_rules:{role:{}}}));
});
test("legacy role decision and exact member identity survive without exposing raw profiles",()=>{
  const row={role:"staff",id:"9007199254740995",name:"QA",active:true,kds_role:"manager",pin_hash:"private"};
  const panel=jobs.directory({members:[row],rules:{roles:{manager:{orders:false}},staff:{[row.id]:{job:"manager",rules:{reports:true}}}}});
  const x=panel.members[0];
  assert.equal(x.id,row.id);assert.equal(x.job,"manager");assert.ok(x.rights.includes("reports"));
  assert.ok(!x.rights.includes("take"));assert.ok(!JSON.stringify(panel).includes("private"));
});
test("step-up accepts only a scoped, single-target rule change",()=>{
  const change={propertyId:"1",job:"manager",etag:"1".repeat(64),rules:{orders:true}};
  const payload={tenantId:randomUUID(),reason:"Adjust shift access",staffAccess:change};
  const check=value=>parseCommand({operation:"lifecycle.transition",payload:value,password:"qa-only-placeholder"},{stepup:true});
  assert.deepEqual(check(payload).payload,payload);
  for(const extra of [{job:"owner"},{staffId:"0"},{staffId:3},{rules:{bill:"true"}},{rules:{money:true}},
    {rules:{orders:false,take:true}},{rules:{roomCheckout:true}},{rules:{payments:true}},{role:"owner"}]){
    assert.throws(()=>check({...payload,staffAccess:{...change,...extra}}));
  }
  assert.throws(()=>check({...payload,release:{action:"publish"}}));
  assert.throws(()=>check({...payload,reason:"no"}));
});
