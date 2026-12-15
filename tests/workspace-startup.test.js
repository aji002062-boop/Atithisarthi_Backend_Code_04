"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {createSaasStore} = require("../saas/store");
const session = {authSession:{session_id:"admin-session", version:7}};
test("overview and tenant list use one transaction and two scoped grants", async () => {
  let tx = 0;
  const calls = [];
  const store = createSaasStore(work => {
    tx++;
    return work({query: async (sql,params) => {
      calls.push(params);
      assert.match(sql, /saas_control\.execute/);
      return {rows:[{result:params[2] === "overview" ? {tenantCount:1} : {tenants:[{name:"Demo"}]}}]};
    }});
  });
  assert.deepEqual(await store.workspace(session), {tenantCount:1, tenants:[{name:"Demo"}]});
  assert.equal(tx,1);
  assert.deepEqual(calls.map(p=>p.slice(0,3)), [["admin-session",7,"overview"],["admin-session",7,"tenants.list"]]);
});
test("missing list grant fails closed even when overview passed",async () => {
  const store = createSaasStore(work=>work({query:async (_,params)=>{
    if (params[2]==="tenants.list") throw new Error("denied");
    return {rows:[{result:{tenantCount:1}}]};
  }}));
  await assert.rejects(store.workspace(session),/denied/);
});
