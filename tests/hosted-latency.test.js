"use strict";
require("./fixtures/isolated-env.cjs");
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {randomUUID,randomBytes} = require("node:crypto");
const {staffAccessSql} = require("../utils/tenant-database");
const {publicAsset,mobileOffer} = require("../utils/public-offer-image");
const origin = "https://example.supabase.co";
const imageUrl = origin+"/storage/v1/object/public/hotel-assets/demo/gallery/dinner.png";
const first = {hotelSlug:"demo",imageUrl};
test("a single role-constrained query binds the entitlement to the validated session", () => {
  const claims = {sid:randomUUID(),sub:"9007199254740993",principal_type:"hotel_staff"};
  const sql = staffAccessSql(claims, "pos","create",15000);
  assert.match(sql,/BEGIN; SET LOCAL statement_timeout = '15000ms'/);
  assert.match(sql,/9007199254740993::bigint/);
  assert.match(sql,/rolname=current_user AND rolname='app_tenant_runtime'/);
  assert.match(sql,/rolcanlogin AND NOT rolsuper AND NOT rolbypassrls/);
  assert.match(sql,/principal->>'status'='active' THEN\s+saas_control.can_use/);
  assert.match(sql,/principal->>'property_id'/);
  assert.match(sql,/COMMIT$/);
  for (const invalid of [{sid:"invalid"}, {sub:"0"}, {sub:"1.0"}, {principal_type:"platform_admin"}]) {
    assert.throws(()=>staffAccessSql({...claims,...invalid},"pos","read",15000));
  }
  assert.throws(()=>staffAccessSql(claims,"other","create",15000));
  assert.throws(()=>staffAccessSql(claims,"pos","other",15000));
  assert.throws(()=>staffAccessSql(claims,"pos","read",-1));
});
test("only first-party public hotel assets are eligible for mobile delivery",() => {
  assert.equal(publicAsset(first,"demo",origin).href,imageUrl);
  for (const url of [imageUrl+"?token=example",imageUrl.replace("demo/","second/"),
    imageUrl.replace("example.","other."),imageUrl.replace("https:","http:"),imageUrl.replace("png","svg")]) {
    assert.equal(publicAsset({...first,imageUrl:url},"demo",origin),null);
  }
  assert.equal(publicAsset(first,"other",origin),null);
});
test("mobile WebP work is shared per admitted payload and never modifies the original",async()=>{
  const sharp=require("sharp"),payload={notification:first,notifications:[first]};
  const sample=await sharp(randomBytes(144*180*3),{raw:{width:144,height:180,channels:3}}).png().toBuffer();
  let calls=0;
  const fetcher=async (url,options)=>{
    calls++;
    assert.equal(url.href,imageUrl);
    assert.equal(options.redirect,"error");
    return new Response(sample,{headers:{"content-type":"image/png"}});
  };
  const [a,b]=await Promise.all([1,2].map(()=>mobileOffer(payload,"demo",origin,fetcher)));
  assert.equal(calls,1);
  assert.equal(a.firstOfferWebp,b.firstOfferWebp);
  assert.equal((await sharp(Buffer.from(a.firstOfferWebp,"base64")).metadata()).format,"webp");
  assert.equal(payload.firstOfferWebp,undefined);
  assert.equal(a.notification.imageUrl,imageUrl);
  assert.equal(await mobileOffer(payload,"second",origin,fetcher),payload);
  await mobileOffer({...payload},"demo",origin,fetcher);
  assert.equal(calls,2);
});
test("media errors and oversized assets retain the original",async()=>{
  for(const fetcher of [async()=>{throw Error("timeout")},async()=>new Response("bad",{headers:{"content-type":"image/png","content-length":"4194304"}})]){
    const payload={notifications:[first]};
    assert.equal(await mobileOffer(payload,"demo",origin,fetcher),payload);
  }
});

test("order scope must be verified before any application query, including on reused connections", async()=>{
  const {runTenantTransaction}=require("../utils/tenant-database");
  const tenantId=randomUUID(),propertyId="9007199254740993";
  let seen=0,wrong=false;
  const sql=[];
  const pool={connect:async()=>({release(){},query:async text=>{
    sql.push(text);
    if(text.startsWith("BEGIN"))return [{},{},{rows:[{rolname:"app_tenant_runtime",rolcanlogin:true,rolsuper:false,rolbypassrls:false}]},
      {rows:[{tenant_id:tenantId,property_id:wrong?"22":propertyId}]}];
  }})};
  const run=()=>runTenantTransaction(pool,{tenantId,propertyId},()=>{seen++;},{readOnly:false,orderSetup:true,statementTimeoutMs:1000});
  await run();
  assert.equal(sql.length,2);
  assert(sql[0].includes(propertyId) && sql[0].includes(tenantId));
  assert.equal(sql[1],"COMMIT");
  wrong=true;
  await assert.rejects(run,{code:"TENANT_CONTEXT_INVALID"});
  assert.equal(sql.at(-1),"ROLLBACK");
  assert.equal(seen,1);
});

test("auth batches keep the restricted role check and reject unexpected input", () => {
  const {authLookupSql} = require("../utils/tenant-database");
  const admin={kind:"admin-session",sid:randomUUID(),principal_type:"platform_admin",sub:"44"};
  const staff={kind:"staff-candidates",slug:"hotel-123"};
  for(const input of [admin,staff]){
    const sql=authLookupSql(input,4000);
    assert.match(sql,/rolname=current_user AND rolname='app_tenant_runtime'/);
    assert.match(sql,/rolcanlogin AND NOT rolsuper AND NOT rolbypassrls/);
    assert.match(sql,/COMMIT$/);
  }
  assert.match(authLookupSql(staff,9000),/^BEGIN READ ONLY; SET LOCAL/);
  assert.match(authLookupSql(admin,9000),/task4_validate_auth_session/);
  for(const value of [{...admin,sid:"bad"},{...admin,sub:"0"},{...admin,principal_type:"hotel_staff"},
    {...staff,slug:"bad slug"},{...staff,slug:""},{...staff,kind:"other"}]){
    assert.throws(()=>authLookupSql(value,4000));
  }
});

test("workspace batching permits only fixed reads and keeps the original grants", () => {
  const {workspaceReadSql} = require("../utils/tenant-database");
  const session = {session_id:randomUUID(),version:"12"};
  const idempotencyKey=randomUUID(), tenantId=randomUUID();
  const sql = cmd => workspaceReadSql(session, cmd, 5000);
  const overview=sql();
  assert.equal(overview.match(/saas_control[.]execute/g).length,2);
  assert.match(overview, /rolname=current_user[^]+rolcanlogin AND NOT rolsuper AND NOT rolbypassrls/);
  for (const operation of ["tenants.list","plans.list","tenants.get","audit.list","usage.get","readiness.get"]) {
    const payload = ["tenants.list","plans.list"].includes(operation) ? {} : {tenantId};
    const q = sql({operation,payload,idempotencyKey});
    assert(q.includes(idempotencyKey) && q.includes(session.session_id) && q.includes(operation));
    assert(q.endsWith("COMMIT"));
    if(payload.tenantId) assert(q.includes(tenantId));
  }
  const cmd = {operation:"tenants.get",payload:{tenantId},idempotencyKey};
  for(const change of [{operation:"lifecycle.transition"}, {stepupToken:"proof"}, {payload:{tenantId:"bad"}},
    {idempotencyKey:"bad"}, {operation:"tenants.list",payload:{search:"abc"}}]) {
    assert.equal(sql({...cmd,...change}),null);
  }
  assert.throws(()=>workspaceReadSql({...session,version:"not-an-id"},cmd,1000));
  assert.throws(()=>workspaceReadSql({...session,session_id:"bad"},cmd,1000));
});
test("staff read projection uses the live principal and all three scope checks", () => {
  const claims={sid:randomUUID(),sub:"1",principal_type:"hotel_staff"};
  const sql=staffAccessSql(claims,"pms","read",15000,true);
  assert.match(sql,/status'='active' THEN set_config\('app.tenant_id',principal->>'tenant_id',true\)/);
  assert.match(sql,/f.tenant_id = scoped.tid::uuid AND f.property_id = scoped.pid::bigint/);
  assert.match(sql,/f.hotel_slug = scoped.principal->>'hotel_slug'/);
  assert(!staffAccessSql(claims,"pms","create",15000).includes("hotel_feature_settings"));
});

test("workspace tab batching retains grants and avoids legacy commercial reads", () => {
  const {workspaceReadSql}=require("../utils/tenant-database");
  const session={session_id:randomUUID(),version:1},tenantId=randomUUID();
  const query=(view,id=tenantId)=>workspaceReadSql(session,{operation:"workspace.scope",payload:{view,tenantId:id}},7000);
  for (const view of ["onboarding","subscriptions","usage","audit","support","domains"]) {
    const sql=query(view);
    assert(sql.includes(tenantId) && sql.includes("tenants.get") && sql.includes("tenants.list"));
    assert.equal(sql.includes("plans.list"),["onboarding","subscriptions"].includes(view));
    assert.equal(sql.includes("usage.get"),view==="usage");
    assert.equal(sql.includes("audit.list"),view==="audit");
    if (["usage","audit"].includes(view)) assert.match(sql,/managed'\)::boolean IS DISTINCT FROM false/);
    assert(!sql.includes("lifecycle.transition"));
  }
  assert.throws(()=>query("other"));
  assert.throws(()=>query("usage","invalid"));
});

test("room source summary is one hotel-scoped read even when legacy RPCs are missing", async () => {
  const {readBookingSourceCounts}=require("../utils/room-booking-source");
  const scope={tenantId:randomUUID(),propertyId:"102",propertySlug:"fake-test"};
  let count=0;
  const transaction=async(context,work,options)=>{
    assert.equal(options.readOnly,true);
    assert.equal(context.tenantId,scope.tenantId);
    return work({query:async (sql,params)=>{
      count++;
      assert.deepEqual(params.slice(0,3),[scope.tenantId,scope.propertyId,scope.propertySlug]);
      assert(params[3].includes("website") && params[4].includes("walk-in"));
      assert.match(sql,/tenant_id = \$1::uuid AND property_id = \$2::bigint AND hotel_slug = \$3/);
      return {rows:[{source_group:"manual",total_count:"12"}]};
    }});
  };
  assert.equal((await readBookingSourceCounts(scope,scope.propertySlug,transaction))[0].total_count,"12");
  await assert.rejects(readBookingSourceCounts(scope,"other",transaction),/scope mismatch/);
  assert.equal(count,1);
});

test("staff snapshots run as one restricted read-only transaction with canonical scope", () => {
  const {staffSnapshotSql} = require("../utils/tenant-database");
  const scope = {tenantId:randomUUID(),propertyId:"39",propertySlug:"private-grand"};
  const sql = "SELECT id FROM public.orders WHERE tenant_id=$1::uuid AND property_id=$2::bigint AND hotel_slug=$3 AND created_at >= $4::timestamptz LIMIT $5";
  const build = (overrides, values = [new Date(0).toISOString(), 150], statement = sql) =>
    staffSnapshotSql({...scope,...overrides}, scope.propertySlug, statement, values, 1400);
  const q = build({});
  assert.match(q,/^BEGIN READ ONLY; SET LOCAL statement_timeout = '1400ms'/);
  assert.match(q,/rolname='app_tenant_runtime'[^]+rolcanlogin AND NOT rolsuper AND NOT rolbypassrls[^]+RAISE EXCEPTION/);
  assert.match(q,/set_config\('app.tenant_id'[^]+set_config\('app.property_id'[^]+SELECT id/);
  assert(q.includes(scope.tenantId));
  assert.match(q,/property_id='39'::bigint AND hotel_slug='private-grand'/);
  assert.match(q,/LIMIT 150; COMMIT$/);
  for(const change of [{tenantId:"other"},{propertyId:"0"},{propertySlug:"other"}]) assert.throws(()=>build(change));
  for(const value of ["bad value", "a'b", -1, 301, null, {}]) {
    assert.throws(()=>build({},[value, 30]));
  }
  assert.throws(()=>build({}, [], "SELECT 1; SELECT 2"));
  assert.throws(()=>build({}, [], "DELETE FROM public.orders"));
  assert.match(build({},[["walk-in","admin"]],"SELECT $4::text[]"),/ARRAY\['walk-in','admin'\]/);
});

test("Usage preserves grant checks and selection, projecting only the business selector and management state", () => {
  const {workspaceReadSql} = require("../utils/tenant-database");
  const session = {session_id:randomUUID(),version:"1"};
  const read = view => workspaceReadSql(session,{operation:"workspace.scope",payload:{view}},3000);
  const q = read("usage");
  for (const op of ["tenants.list","tenants.get","usage.get"]) assert(q.includes(op));
  assert.match(q,/jsonb_array_elements[^]+WITH ORDINALITY/);
  assert.match(q,/detail->'tenant'->'managed'/);
  assert.match(q,/IS DISTINCT FROM false AND tid IS NOT NULL/);
  assert.doesNotMatch(read("onboarding"),/WITH ORDINALITY/);
});

test("dashboard projections keep exclusive stay dates, maintenance boundaries and private receipt visibility", async t => {
  const db = require("../utils/tenant-database");
  const {readRoomOperations} = require("../utils/room-availability");
  const {readBookingFirstPage} = require("../utils/room-booking-source");
  const scope = {tenantId:randomUUID(),propertyId:"12",propertySlug:"qa-scope"};
  const runs = [];
  t.mock.method(db,"readStaffSnapshot",async (s,slug,query,params) => {
    runs.push(db.staffSnapshotSql(s,slug,query,params,3000));
    return {rows:[{rooms:[],bookings:[],blocked:["11"],data:[],counts:[],count:0}]};
  });
  const board = await readRoomOperations(scope, scope.propertySlug, "2026-11-13", "2026-11-16");
  assert(board.maintenanceBlockedRoomIds.has("11"));
  assert.match(runs[0],/check_in_date < '2026-11-16'::date AND check_out_date > '2026-11-13'::date/);
  assert.match(runs[0],/start_at < [^]+end_at IS NULL OR end_at > /);
  assert.equal(runs[0].match(/hotel_slug = 'qa-scope'/g).length,3);
  await readBookingFirstPage(scope,scope.propertySlug,"manual",25,true);
  await readBookingFirstPage(scope,scope.propertySlug,"website",25,false);
  assert.match(runs[1],/room_checkout_receipts/);
  assert.match(runs[1],/b.booking_source = ANY\(ARRAY\['staff'/);
  assert.match(runs[2],/b.booking_source = ANY\(ARRAY\['online'/);
  assert.doesNotMatch(runs[2],/room_checkout_receipts|advance_paid|total_amount|payment_status/);
  await assert.rejects(readBookingFirstPage(scope,scope.propertySlug,"other",25,true));
  await assert.rejects(readBookingFirstPage(scope,scope.propertySlug,"website",51,true));
  assert.equal(runs.length,3);
});

test("startup refills idle slots after temporary database contention and respects the pool cap", async () => {
  const {prepareStaffPool}=require("../utils/tenant-database");
  const waits=[], bursts=[];
  let calls=0;
  const pool={options:{min:8}, totalCount:0, idleCount:0, waitingCount:0,
    async query(sql) {
      assert.equal(sql,"SELECT 1");
      calls++;
      if(!waits.length)throw new Error("outgoing release still active");
      if(this.idleCount)this.idleCount--;else this.totalCount++;
      assert(this.totalCount<=8);
      await Promise.resolve();
      this.idleCount++;
    }};
  await prepareStaffPool(pool,async ms=>{
    bursts.push(calls); calls=0;waits.push(ms);
    pool.totalCount=pool.idleCount=2;
  });
  assert.deepEqual(bursts,[3]);
  assert.equal(pool.totalCount,8);
  assert.equal(pool.idleCount,8);
  assert.equal(calls,8);
  pool.ended=true;
  await prepareStaffPool(pool);
  assert.equal(calls,8);
});

test("bounded table inputs require an active POS creation decision and never take a body argument", () => {
  const claims={sid:randomUUID(),sub:"1",principal_type:"hotel_staff"};
  const sql=staffAccessSql(claims,"pos","create",15000,"table-order");
  assert.match(sql,/principal->>'status' = 'active' AND decision->>'allowed' = 'true'/);
  assert.equal(sql.match(/LIMIT 65/g).length,3);
  assert.equal(sql.match(/hotel_slug = \(auth.principal->>'hotel_slug'\)/g).length,5);
  assert.ok(!sql.includes("$4"));
  for(const [cap,op] of [["pos","read"],["pms","create"],["continuity","read"]]){
    assert.ok(!staffAccessSql(claims,cap,op,15000,"table-order").includes("public.menu_items"));
  }
  const requested = require("../utils/tenant-database").orderInputsSql();
  assert.ok(!requested.includes("LIMIT 65"));
  assert.ok(requested.includes("ANY($4::text[])"));
});

test("staff table writes bind data, guard scope and finish only on the final sync",async()=>{
  const {runTableOrder}=require("../utils/tenant-database");
  const scope={tenantId:randomUUID(),propertyId:"7",propertySlug:"first"};
  const args={p_operation_scope:"staff_table_order_create", p_order:{hotel_slug:"first",note:"customer text ' $1"},
    p_request_fingerprint:"digest",p_idempotency_key:"unique-key"};
  let calls=0,fail=false;
  const pool={async query(q){
    calls++;
    const steps=[],texts=[],binds=[];
    q.prepare({
      parse({text}){steps.push("parse");texts.push(text)},
      bind({values}){steps.push("bind");binds.push(values)},
      describe(){},execute(){steps.push("execute")},sync(){steps.push("sync")},
      parsedStatements:{},submittedNamedStatements:{}
    });
    assert.deepEqual(steps,["parse","bind","execute","parse","bind","execute","sync"]);
    assert.equal(binds[0][0],scope.tenantId);
    assert.equal(binds[1][2],JSON.stringify(args.p_order));
    assert.ok(!texts.join("").includes("customer text"));
    for (const sql of texts) assert.match(sql,/NOT rolsuper AND NOT rolbypassrls/);
    assert.match(texts[1],/current_setting\('app.tenant_id'/);
    assert.match(texts[1],/current_setting\('app.property_id'/);
    return [{rows:[{tenant_id:scope.tenantId,property_id:"7"}]},{command:"SELECT",rows:fail?[]:[{task6_create_order_atomic:{ok:true}}]}];
  }};
  await assert.rejects(runTableOrder({...scope,propertySlug:"other"},args,pool),{code:"TENANT_CONTEXT_INVALID"});
  assert.equal(calls,0);
  const result=await runTableOrder(scope,args,pool);
  assert.equal(result.rows[0].task6_create_order_atomic.ok,true);
  fail=true;
  await assert.rejects(runTableOrder(scope,args,pool),{code:"TENANT_CONTEXT_INVALID"});
  assert.equal(calls,2);
});
