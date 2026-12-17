"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {createReadBatcher,isDatabaseUnavailable}=require("../utils/tenant-read-batch");
const {runtimePoolLimit}=require("../utils/tenant-database");

test("session pool reserves headroom and respects smaller configured limits",()=>{
  const dsn="postgres://runtime@shared.pooler.supabase.com:5432/postgres";
  assert.equal(runtimePoolLimit(dsn,10),6);
  assert.equal(runtimePoolLimit(dsn,3),3);
  assert.equal(runtimePoolLimit(dsn.replace("5432","6543"),10),10);
  assert.equal(runtimePoolLimit("postgres://localhost:5432/x",12),12);
});

test("capacity and connectivity errors do not invalidate credentials",()=>{
  for (const code of ["XX000","53300","57P01","08006","ETIMEDOUT","TENANT_BATCH_INVALID"]) {
    assert.ok(isDatabaseUnavailable({code}));
  }
  for (const code of ["AUTH_SESSION_REVOKED","AUTH_SESSION_INVALID","TOKEN_EXPIRED","42501"]) {
    assert.equal(isDatabaseUnavailable({code}),false);
  }
});

test("bounded batches preserve result ownership, session and tenant, and never replay",async()=>{
  const schedule=createReadBatcher({delay:2,capacity:3});
  const calls=[];
  const pool={async query(sql){
    calls.push(sql);
    return sql.split(";\n").flatMap(tag=>[{command:"BEGIN"},{command:"SELECT",rows:[{tag}]},{command:"COMMIT"}]);
  }};
  const read=(key,tag)=>schedule(pool,key,tag,["BEGIN","SELECT","COMMIT"]);
  const out=await Promise.all([read("hotel1","a"),read("hotel2","b"),read("hotel1","c"),
    read("hotel1","d"),read("hotel1","e"),read("session1","f"),read("session2","g")]);
  assert.deepEqual(out.map(x=>x[1].rows[0].tag),["a","b","c","d","e","f","g"]);
  assert.deepEqual(calls.sort(),["a;\nc;\nd","b","e","f","g"]);
  await read("hotel1","a");
  assert.equal(calls.length,6);
});

test("failed and truncated batches return no partial result and release their queue",async()=>{
  const schedule=createReadBatcher({capacity:2});
  let count=0;
  const pool={async query(){
    if(++count===1)throw Object.assign(new Error("capacity"),{code:"XX000"});
    return [{command:"SELECT"}];
  }};
  const read=()=>schedule(pool,"property","test",["SELECT"]);
  for (const code of ["XX000","TENANT_BATCH_INVALID"]){
    const pair=await Promise.allSettled([read(),read()]);
    assert.ok(pair.every(x=>x.status==="rejected"&&x.reason.code===code));
  }
  assert.deepEqual(await read(),[{command:"SELECT"}]);
});

test("order projection preserves nullable fields, financial fractions and nested rounds",()=>{
  const {decodeOrderHistory,STAFF_ORDER_LIST_FIELDS,scopedOrdersSql} = require("../utils/staff-order-projection");
  const cols=STAFF_ORDER_LIST_FIELDS.split(",");
  const order=Object.fromEntries(cols.map((col,i)=>[col,i]));
  Object.assign(order,{items:[{qty:1,id:"tea",orderRoundSequence:2}],totals:{gst:0.15},paid_at:null});
  const values=cols.map(col=>order[col]);
  assert.deepEqual(decodeOrderHistory(values),order);
  assert.throws(()=>decodeOrderHistory(values.slice(1)));
  assert.ok(scopedOrdersSql({}).includes("jsonb_build_array("+cols.map(col=>"o."+col).join(",")+") AS ticket"));
  assert.ok(scopedOrdersSql({kitchen:true}).includes("to_jsonb(o) AS ticket"));
});

test("only a negotiated order list compresses and its decoded JSON is identical", async () => {
  const {sendOrderList}=require("../utils/staff-order-response");
  const payload={orders:Array(110).fill({id:7,hotelSlug:"demo",items:[{name:"Coffee",qty:3}],financialsVisible:false})};
  for (const accepts of ["gzip","identity",null]) {
    const headers={};
    const res={vary:name=>headers.vary=name,set:(k,v)=>headers[k]=v,send:x=>x,json:x=>x};
    const req={headers:{"accept-encoding":accepts},acceptsEncodings:()=>accepts};
    const result=await sendOrderList(req,res,payload);
    assert.equal(headers.vary,"Accept-Encoding");
    if(accepts==="gzip"){
      assert.equal(headers["Content-Encoding"],"gzip");
      assert.deepEqual(JSON.parse(require("node:zlib").gunzipSync(result)),payload);
      assert.equal(await sendOrderList(req,res,{orders:[]}).then(x=>x.orders.length),0);
    }else{
      assert.equal(result,payload);
      assert.equal(headers["Content-Encoding"],undefined);
    }
  }
});

test("verified property selects a queue, every request keeps its own principal and capability",async()=>{
  const {staffAccessBatchKey,staffAccessSql}=require("../utils/tenant-database");
  const {randomUUID}=require("node:crypto");
  const a={tenant_id:randomUUID(),property_id:"4",sid:randomUUID(),sub:"12",principal_type:"hotel_staff"};
  const b={...a,sid:randomUUID(),sub:"13"};
  assert.equal(staffAccessBatchKey(a),staffAccessBatchKey(b));
  assert.notEqual(staffAccessBatchKey(a),staffAccessBatchKey({...a,property_id:"5"}));
  assert.notEqual(staffAccessBatchKey(a),staffAccessBatchKey({...a,tenant_id:randomUUID()}));
  assert.throws(()=>staffAccessBatchKey({...a,property_id:"4:5"}));
  const schedule=createReadBatcher({capacity:2});
  const commands=["BEGIN","SET","SELECT","COMMIT"];
  const pool={async query(sql){
    const parts=sql.split("COMMIT").slice(0,2);
    return parts.flatMap((part,i)=>{
      const principal=i?b:a;
      assert.ok(part.includes(principal.sid));
      assert.ok(!part.includes((i?a:b).sid));
      assert.ok(part.includes(i?"'pms'":"'pos'"));
      return commands.map(command=>({command,rows:command==="SELECT"?[{principal}]:[]}));
    });
  }};
  const results=await Promise.all([a,b].map((c,i)=>schedule(pool,staffAccessBatchKey(c),
    staffAccessSql(c,i?"pms":"pos","read",5000,true),commands)));
  assert.deepEqual(results.map(x=>x[2].rows[0].principal),[a,b]);
});

test("candidate lookup latency or failure cannot mix simultaneous staff sign-ins",async()=>{
  const {matchStaffPin}=require("../utils/staff-pin-match");
  const bcrypt=require("bcryptjs");
  const row={pin_hash:bcrypt.hashSync("fixture",4)};
  const lookups=await Promise.allSettled([
    matchStaffPin(Promise.reject(new Error("lookup failed")),"fixture"),
    matchStaffPin(Promise.resolve([row]),"fixture"),
    matchStaffPin(Promise.resolve(null),"fixture")
  ]);
  assert.equal(lookups[0].status,"rejected");
  assert.equal(lookups[1].value,row);
  assert.equal(lookups[2].value,null);
});

test("persistent shared pool capacity rejection queues reads on live connections only",async()=>{
  const {prepareStaffPool}=require("../utils/tenant-database");
  const setup=(sharedSessionPool,code,slots)=>({
    sharedSessionPool,options:{min:6,max:6},totalCount:slots,idleCount:slots,waitingCount:0,
    async query(){throw Object.assign(new Error("test fixture"),{code})}
  });
  const limited=setup(true,"XX000",4);
  const waits=[];
  await prepareStaffPool(limited,async n=>waits.push(n));
  assert.deepEqual(waits,[3000,7000,12000]);
  assert.deepEqual(limited.options,{min:4,max:4});
  for (const pool of [setup(true,"XX000",0),setup(false,"53300",4),setup(true,"42501",4)]) {
    await assert.rejects(prepareStaffPool(pool,async()=>{}));
    assert.deepEqual(pool.options,{min:6,max:6});
  }
});

test("scoped dashboards select only fixed, compatible queries with validated dates and limits",()=>{
  const {dashboardRead,dashboardSql}=require("../utils/staff-dashboard-read");
  const {staffAccessSql}=require("../utils/tenant-database");
  const env={tenantRuntimeEnabled:true,tenantRuntimeWritesEnabled:true,tenantRuntimeStaffMenuEnabled:true,tenantRuntimeStaffOrderingSettingsEnabled:true};
  const dates={checkInDate:"2026-12-17",checkOutDate:"2026-12-18"};
  const route=(path,query={},method="GET")=>({method,originalUrl:"/api/staff/"+path,query});
  const claims={sid:require("crypto").randomUUID(),principal_type:"hotel_staff",sub:"12"};
  for(const [path,key,cap,query] of [
    ["notifications/summary","summary","continuity"],["ordering-settings","settings","pos"],
    ["room-booking/bookings","bookings","pms",{source:"manual",limit:"25"}],
    ["menu","menu","pos"],["orders","orders","pos",{limit:"40"}],
    ["room-booking/rooms","rooms","pms"],["room-booking/advance-policy","policy","pms"],
    ["room-booking/operations","operations","pms",dates]
  ]) {
    const spec=dashboardRead(route(path,query),cap,env);
    assert.equal(spec.kind,key);
    const sql=staffAccessSql(claims,cap,"read",5000,spec);
    assert.match(sql,/task4_validate_auth_session/);
    assert.match(sql,/saas_control.can_use/);
    assert.match(sql,/decision->>'allowed' = 'true'/);
    assert.match(sql,/AS dashboard_rows FROM auth/);
    if (key==="bookings") {
      const privateFields = /room_checkout_receipts|advance_paid|total_amount|payment_status/;
      assert.equal(sql.split("WITH visible AS MATERIALIZED").length,2);
      const [common,ownerBranch] = sql.split("WHEN auth.principal->>'role' = 'owner' THEN ");
      assert(!privateFields.test(common));
      const [ownerSql, staffSql] = ownerBranch.split("ELSE '{}'::jsonb END");
      assert.match(ownerSql,/public.room_checkout_receipts/);
      assert.match(ownerSql,/b.advance_paid/);
      assert(staffSql && !privateFields.test(staffSql));
      assert(!privateFields.test(dashboardSql({...spec,ownerPage:true,withReceipts:true},cap)));
    }
    if (key==="summary") {
      assert.match(sql,/staff_id = .auth.principal->>'principal_id'/);
      assert.match(sql,/LIMIT 500/);
    }
    assert.match(sql,/auth.tid::uuid/);
    assert.match(sql,/auth.pid::bigint/);
    assert.match(sql,/auth.principal->>'hotel_slug'/);
    assert(!/undefined|\$[0-9]/.test(sql));
    assert(!dashboardRead(route(path,query,"POST"),cap,env));
    assert(!dashboardRead(route(path,query),cap,{...env,tenantRuntimeWritesEnabled:false}));
    assert(!staffAccessSql(claims,cap,"create",5000,spec).includes("dashboard_rows"));
    assert.throws(()=>dashboardSql(spec,cap==="pos"?"pms":"pos"));
  }
  assert(!dashboardRead(route("orders",{range:"today"}),"pos",env));
  assert(!dashboardRead(route("orders",{limit:"100"}),"pos",env));
  assert(!dashboardRead(route("room-booking/operations",{...dates,checkOutDate:"bad"}),"pms",env));
  assert.throws(()=>dashboardSql({kind:"operations",start:"bad",end:dates.checkOutDate},"pms"));
  assert.throws(()=>dashboardSql({kind:"orders",limit:"40"},"pos"));
});

test("display scheduling preserves bcrypt, principal ordering and credential boundaries", async()=>{
  const bcrypt=require("bcryptjs");
  const {matchStaffPin}=require("../utils/staff-pin-match");
  const rows=["a","b","c","d","e","c"].map((x,i)=>({i,pin_hash:bcrypt.hashSync("fixture-"+x,4)}));
  const out=await Promise.all(["a","b","c","d","e","x"].map((x,i)=>
    matchStaffPin(rows,"fixture-"+x,{kitchenDisplay:i>=2})));
  assert.deepEqual(out.map(x=>x?.i),[0,1,2,3,4,undefined]);
});

test("form and JSON login use the same PIN validation and only explicit display hints",()=>{
  const {staffLoginSchema}=require("../validators/staff");
  const payload={hotelSlug:"example",pin:"fixture"};
  assert.deepEqual(staffLoginSchema.parse(payload),payload);
  for(const value of [true,"true"]){
    assert.equal(staffLoginSchema.parse({...payload,kitchenDisplay:value}).kitchenDisplay,true);
  }
  assert(!staffLoginSchema.safeParse({...payload,kitchenDisplay:"arbitrary"}).success);
  assert(!staffLoginSchema.safeParse({...payload,kitchenDisplay:"true",pin:""}).success);
});

test("a login hint alone cannot grant access to the live Kitchen projection",async()=>{
  const source=require("node:fs").readFileSync(require.resolve("../routes/staff"),"utf8");
  const staff={id:"12",tenant_id:"A",property_id:"17",hotel_slug:"test"};
  const valid={staffUser:{sub:"12"},tenant:{id:"A"},property:{id:"17"},staffHotelSlug:"test",
    staffPlan:{managed:true},staffKdsRole:"kitchen",staffActiveTickets:[]};
  for(const change of [{},{deny:true},{food:false},{staffUser:{sub:"2"}},{staffPlan:null},
      {tenant:{id:"B"}},{property:{id:"18"}},{staffHotelSlug:"other"},{staffKdsRole:"expo"},
      {staffActiveTickets:null},{financial:true}]){
    let called=false;
    const ctx={requireStaffAuth:async(req,res,next)=>{
      assert.equal(req.headers.authorization,"Bearer signed");
      assert.equal(req.originalUrl,"/api/staff/kds/orders");
      if(!change.deny){Object.assign(req,valid,change);await next()}
    },requireStaffFoodModule:(req,res,next)=>{if(change.food!==false)next()},
    canStaffViewOrderFinancials:()=>change.financial===true,readKitchenTickets:async(req,opts)=>{
      assert.deepEqual({...opts},{hotelSlug:"test",limit:120,includeCancelled:false,includeServed:false});
      called=true;return [];
    },kitchenBoardResponse:()=>true};
    require("node:vm").runInNewContext(source.slice(source.indexOf("async function initialKitchenBoard("),
      source.indexOf('router.get("/kds/orders"')),ctx);
    assert.equal(await ctx.initialKitchenBoard("signed",staff),Object.keys(change).length?null:true);
    assert.equal(called,!Object.keys(change).length);
  }
});

test("compact event rows preserve notification routing, timestamps and unread counts",()=>{
  const {decodeSummaryEvents}=require("../utils/staff-dashboard-read");
  const {resolveNotificationCardKey}=require("../utils/notification-card-map");
  const {buildNotificationSummary}=require("../utils/notification-summary");
  const at="2026-12-17T09:00:14+00:00";
  const events=decodeSummaryEvents([
    [21,at,"order_created",["staff",null,null,"qr",null]],
    [20,at,"order_created",[null,null,"website",null,"room_service"]],
    [19,at,"order_created",[null,null,"website",null,null]],
    [18,at,"order_created",[null,null,"staff",null,null]],
    [17,at,"booking_request",null]
  ]);
  assert.deepEqual(events.slice(0,4).map(resolveNotificationCardKey),
    ["qr-orders","staff-orders","website-orders","staff-orders"]);
  assert.deepEqual(events[4],{id:17,created_at:at,event_type:"booking_request"});
  assert.deepEqual(decodeSummaryEvents([]),[]);
  const ctx={hotelSlug:"example",isManager:true,canUseFood:true};
  const summary=buildNotificationSummary(ctx,events,{available:true,cursors:{"staff-orders":18}});
  assert.deepEqual(summary.cards["staff-orders"].unreadEventIds,[20]);
  assert.equal(summary.cards["staff-orders"].latestAt,at);
});

test("concurrent login batches retain separate transactions and fresh results",async()=>{
  const {authLookupSql}=require("../utils/tenant-database");
  const logins=createReadBatcher({delay:2,capacity:4});
  const sent=[];
  let seq=0;
  const commands=["BEGIN","SET","SELECT","COMMIT"];
  const pool={async query(sql){
    sent.push(sql);
    return sql.split("COMMIT").slice(0,-1).flatMap(s=>{
      assert(s.includes("task4_get_staff_login_candidates"));
      return commands.map(command=>({command,rows:command==="SELECT"?[{seq:++seq}]:[]}));
    });
  }};
  const lookup=slug=>logins(pool,slug,authLookupSql({kind:"staff-candidates",slug},5000),commands);
  const groups=await Promise.all([lookup("demo"),lookup("second"),lookup("demo")]);
  assert.equal(new Set(groups.map(x=>x.at(-2).rows[0].seq)).size,3);
  assert.equal(sent.length,2);
  await lookup("demo");
  assert.equal(sent.length,3);
});

test("negotiated small board and booking lists keep IDs, money and UTF-8 intact",async()=>{
  const {sendStaffList}=require("../utils/staff-order-response");
  const body={items:Array(30).fill({table:"G01",ref:"8:round:1",name:"caf\u00e9",tax:4.25})};
  assert(Buffer.byteLength(JSON.stringify(body))<4096);
  const req={headers:{"accept-encoding":"gzip"},acceptsEncodings:()=>"gzip"};
  const headers={};
  const res={vary:v=>headers.vary=v,set:(k,v)=>headers[k]=v,json:x=>x,send:x=>x};
  const out=await sendStaffList(req,res,body);
  assert.equal(headers["Content-Encoding"],"gzip");
  assert.deepEqual(JSON.parse(require("node:zlib").gunzipSync(out)),body);
});

test("shared pool warms only metadata and supports missing optional modules",async()=>{
  const {prepareStaffPool}=require("../utils/tenant-database");
  for(const code of [null,"42P01","42501"]){
    const sqls=[];
    const pool={sharedSessionPool:true,options:{min:1},totalCount:0,idleCount:0,waitingCount:0,
      async query(sql){
        sqls.push(sql);
        if(code && sqls.length===1)throw Object.assign(new Error("optional"),{code});
        this.totalCount=1;
      }};
    await prepareStaffPool(pool);
    const sql=sqls[0];
    assert(sql.endsWith(" LIMIT 0"));
    for(const part of sql.slice(0,-8).split(" UNION ALL ")){
      assert.match(part,/^SELECT 1 FROM public\.[a-z_]+ WHERE FALSE$/);
    }
    assert.deepEqual(sqls.slice(1),code?["SELECT 1"]:[]);
  }
});
