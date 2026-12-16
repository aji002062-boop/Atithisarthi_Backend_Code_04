"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {createSaasStore} = require("../saas/store");
const session = {authSession:{session_id:"admin-session", version:7}};
test("overview and tenant list use one round trip with two independent grants", async () => {
  let tx = 0;
  const calls = [];
  const store = createSaasStore(work => {
    tx++;
    return work({query: async (sql,params) => {
      calls.push(params);
      assert.equal(sql.match(/saas_control[.]execute/g).length,2);
      assert.match(sql,/'overview'[^]+'tenants[.]list'/);
      return {rows:[{overview:{tenantCount:1},list:{tenants:[{name:"Demo"}]}}]};
    }});
  });
  assert.deepEqual(await store.workspace(session),{tenantCount:1,tenants:[{name:"Demo"}]});
  assert.equal(tx,1);
  assert.deepEqual(calls,[["admin-session",7]]);
});
test("absent tenant list never yields a partial workspace", async () => {
  const store = createSaasStore(work=>work({query:async()=>({rows:[{overview:{tenantCount:1}}]})}));
  await assert.rejects(store.workspace(session), /TASK8_WORKSPACE_UNAVAILABLE/);
});
test("missing list grant fails closed even when overview passed",async () => {
  const store = createSaasStore(work=>work({query:async (_,params)=>{
    if (_.includes("'tenants.list'")) throw new Error("denied");
    return {rows:[{result:{tenantCount:1}}]};
  }}));
  await assert.rejects(store.workspace(session),/denied/);
});
