"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {roomReportData,reportRows}=require("../utils/room-report-data");
test("report pagination preserves 5,000 stays and 10,000 receipts under a reduced server row cap",async()=>{
  const rows=(n,fn)=>Array.from({length:n},(_,i)=>({id:i+1,...fn?.(i)}));
  const data={room_bookings:rows(5000),rooms:rows(100),room_types:rows(4),
    room_booking_payments:rows(10000,i=>({booking_id:1+Math.floor(i/2),amount:1+i%2}))};
  const db={from(table){
    let values=data[table],options,scope,sorted=false;
    return {
      select(columns,o){options=o;return this},
      eq(k,v){scope=[k,v];return this},
      order(k){sorted=k==="id";return this},
      gt(k,v){assert.equal(k,"check_out_date");return this},
      lt(k,v){assert.equal(k,"check_in_date");return this},
      in(k,ids){const set=new Set(ids);values=values.filter(x=>set.has(x[k]));return this},
      async range(a,b){
        assert.deepEqual(scope,["hotel_slug","fiction"]);assert(sorted);assert(b-a<500);
        return {data:values.slice(a,Math.min(b+1,a+330)),count:options.count?values.length:null};
      }
    };
  }};
  const result=await roomReportData(db,"fiction","2026-01-01","2027-01-01",5000);
  assert.equal(result.rooms.length,100);assert.equal(result.bookings.length,5000);
  assert.equal(new Set(result.payments.map(x=>x.id)).size,10000);
  assert.equal(result.payments.reduce((s,x)=>s+x.amount,0),15000);
});
test("partial report reads reject on missing rows or a failed page",async()=>{
  for(const error of [null,new Error("connection")]){
    await assert.rejects(reportRows(()=>({range:async()=>({data:[],count:7,error})})));
  }
});

test("embedded checkout amounts preserve the ledger projection and stay out of the response", () => {
  const {reconcileEmbeddedAdvances}=require("../utils/room-report-data");
  const entries=[
    {id:35,booking_status:"checked_out",total_amount:2100,advance_paid:2100,checkout_amounts:[{booking_id:35,room_amount:1900}]},
    {id:36,booking_status:"checked_out",total_amount:2100,advance_paid:2100,checkout_amounts:{booking_id:36,room_amount:0}},
    {id:37,booking_status:"checked_out",total_amount:2100,advance_paid:100,checkout_amounts:[{booking_id:37,room_amount:1800}]},
    {id:38,booking_status:"cancelled",total_amount:2100,advance_paid:100,checkout_amounts:[{booking_id:38,room_amount:2100}]},
    {id:39,booking_status:"checked_out",total_amount:2100,advance_paid:100,checkout_amounts:[{booking_id:35,room_amount:2100}]},
    {id:43,booking_status:"checked_out",total_amount:4200,advance_paid:4200,checkout_amounts:{booking_id:43,room_amount:4200}}
  ];
  reconcileEmbeddedAdvances(entries);
  assert.deepEqual(entries.map(b=>b.advance_paid),[200,2100,100,100,100,0]);
  assert(!entries.some(b=>"checkout_amounts" in b));
});

test("two report cards share only concurrent reads in an identical authorized scope",async()=>{
  const {concurrentReportRead}=require("../utils/staff-report-read");
  let calls=0;
  const read=concurrentReportRead(async()=> ++calls);
  const req={authSession:{session_id:"s1",version:1},tenant:{id:"t1"},property:{id:1,slug:"alpha"},path:"/orders-reports"};
  const req2={...req,path:"/orders-item-sales-reports"};
  const input={hotelSlug:"alpha",startDate:new Date(0)};
  const first=read(req,input);
  assert.equal(read(req2,input),first);
  assert.notEqual(read({...req2,authSession:{session_id:"s2",version:1}},input),first);
  assert.notEqual(read({...req2,tenant:{id:"other"}},input),first);
  assert.notEqual(read(req2,{...input,startDate:new Date(1)}),first);
  assert.notEqual(read(req2,{...input,hotelSlug:"other"}),first);
  await first;
  assert.equal(calls,5);
  assert.equal(await read(req2,input),6);
});

test("dashboard report handlers read only the authenticated hotel and reject missing scope", async () => {
  const source = require("node:fs").readFileSync(require.resolve("../routes/staff"), "utf8");
  const handlers = new Map(), reads = [];
  const start = new Date("2026-01-01T00:00:00Z");
  const context = {
    router: { get(path, ...chain) { handlers.set(path, chain.at(-1)); } },
    requireStaffAuth() {}, requireStaffManagerAccess() {}, requireStaffFoodReports() {},
    require, STAFF_REPORT_BATCH_SIZE: 10, foodSalesRows: rows => rows,
    getStaffOperationalReportStarts: () => ({ earliestStart: start }),
    buildStaffOperationalReports: rows => rows, buildStaffItemSalesReports: rows => rows,
    buildStaffOrderTrend: () => ({}), getStaffOrderTotalAmount: () => 0,
    supabase: { from(table) {
      assert.equal(table, "orders");
      return {
        select() { return this; }, order() { return this; }, range() { return this; },
        eq(column, slug) {
          assert.equal(column, "hotel_slug");
          reads.push(slug);
          this.data = [{ slug }];
          return this;
        },
        gte(column, value) {
          assert.equal(column, "created_at");
          assert.equal(value, start.toISOString());
          return this;
        }
      };
    } }
  };
  const query = source.slice(source.indexOf("async function fetchStaffOrdersForReports("),
    source.indexOf("async function fetchStaffOrdersForBusinessReport("));
  const routes = source.slice(source.indexOf("const readDashboardOrders ="),
    source.indexOf('router.get("/reports/business"'));
  require("node:vm").runInNewContext(query + routes, context);
  async function invoke(path, slug) {
    const req = { path, staffHotelSlug: slug, query: { hotelSlug: "ignored" },
      authSession: { session_id: "session-" + slug, version: 1 }, tenant: { id: slug }, property: { id: slug, slug } };
    const res = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
    await handlers.get(path)(req, res);
    return res;
  }
  for (const path of ["/orders-reports", "/orders-item-sales-reports"]) {
    const denied = await invoke(path, "");
    assert.equal(denied.code, 403);
    assert.equal(denied.body.success, false);
  }
  assert.deepEqual(reads, []);
  await Promise.all(["harbor", "garden"].flatMap(slug => [...handlers.keys()].map(async path => {
    const result = await invoke(path, slug);
    assert.equal(result.code, 200);
    assert.equal(result.body.hotelSlug, slug);
    assert.equal((result.body.reports || result.body.itemSalesReports)[0].slug, slug);
  })));
  assert.deepEqual(reads.sort(), ["garden", "harbor"]);
});
