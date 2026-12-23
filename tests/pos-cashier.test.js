"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),{randomUUID}=require("node:crypto");
const {Pool}=require("pg");
const {allocate,quote,collect,shifts,shiftAction}=require("../utils/pos-cashier");
const {day}=require("../utils/property-day-close");
const jobs=require("../utils/staff-jobs");

test("split is exact in paise across add-ons",()=>{
  const due=[{amount:103},{amount:201}];
  const parts=[{method:"cash",amount:150},{method:"upi",amount:154}];
  assert.deepEqual(allocate(due,parts).map(x=>x.parts.map(p=>p.amount)),[[103],[47,154]]);
  assert.throws(()=>allocate(due,[parts[0]]),/balance/);
  assert.throws(()=>allocate(due,[parts[0],parts[0]]),/once/);
});
test("cashier and manager cannot sign owner closes or acquire each other's rights",()=>{
  for(const [method,path,right] of [["GET","quote/:id","collect"],["POST","shifts","collect"],["GET","day","reports"]]) {
    const task=jobs.taskFor(method,"/api/staff/cashier/"+path);
    assert.equal(task,right);
    for (const preset of Object.values(jobs.presets)) assert.equal(jobs.allows(preset,task),preset.includes(right));
  }
  assert.equal(jobs.taskFor("POST","/api/staff/cashier/day"),undefined);
  assert.equal(jobs.taskFor("POST","/api/staff/cashier/receipt/:id/correct"),undefined);
});

test("food method periods are local calendar dates even on a UTC host",()=>{
  const {collectionWindow}=require("../utils/property-day-close");
  const window=(range,extra={})=>collectionWindow({range,...extra},"Asia/Kolkata",
    new Date("2026-03-31T20:00:00Z")).map(d=>d.toISOString().slice(0,16));
  assert.deepEqual(window("today"),["2026-03-31T18:30","2026-04-01T18:30"]);
  assert.deepEqual(window("last_month"),["2026-02-28T18:30","2026-03-31T18:30"]);
  assert.deepEqual(window("month",{label:"2024-02"}),["2024-01-31T18:30","2024-02-29T18:30"]);
});

// Opt-in only on a disposable loopback PostgreSQL cluster. No application URL is used.
test("isolated PostgreSQL 17 cashier workflows",{skip:!process.env.CASHIER_PG_PASSWORD},async t=>{
  const config={host:"127.0.0.1",port:57419,user:"postgres",database:"postgres",ssl:false,
    password:process.env.CASHIER_PG_PASSWORD};
  const admin=new Pool(config),database="fixture_"+randomUUID().replaceAll("-","");
  await admin.query("create database "+database);
  const pool=new Pool({...config,database});
  t.after(async()=>{await pool.end();await admin.query("drop database "+database);await admin.end();});
  for(const name of ["anon","authenticated","service_role","app_tenant_runtime"]) {
    if(!(await admin.query("select from pg_roles where rolname=$1",[name])).rowCount) await admin.query("create role "+name);
  }
  const scope="tenant_id uuid,property_id bigint,hotel_slug text";
  await pool.query(`
    create table orders(${scope},id bigint primary key,parent_order_id text,order_version bigint default 1,
      status text default 'new',payment_status text default 'unpaid',payment_method text default 'COD',
      payment_gateway text,payment_metadata jsonb,paid_at timestamptz,created_at timestamptz default now(),
      payment_amount numeric,payment_verified_at timestamptz,bill_number text,billed_at timestamptz,
      gateway_order_id text,gateway_payment_id text,financial_snapshot_version integer,billing_status text,items jsonb,
      room_service_charge_to_room boolean default false,totals jsonb default '{"total":10.03}');
    create table food_payment_refunds(${scope},order_id bigint,request_id uuid,mode text,status text,amount_minor bigint,
      reviewed_at timestamptz,created_at timestamptz);
    create table room_booking_payments(${scope},id bigint,booking_id bigint,paid_at timestamptz,amount numeric,payment_method text,payment_type text,payment_status text);
    create table room_booking_refunds(${scope},id bigint,booking_id bigint,created_at timestamptz,amount numeric,payment_method text,status text);
    create table room_checkout_receipts(${scope},id bigint,booking_id bigint,paid_at timestamptz,food_amount numeric,payment_method text,payment_status text);
    create table room_bookings(${scope},id bigint,room_id bigint,check_in_date date,check_out_date date,booking_status text,checked_in_at timestamptz,checked_out_at timestamptz,balance_amount numeric,total_amount numeric);
    create table rooms(${scope},is_active boolean);
    create table hotel_staff_access(${scope},id bigint,role text,is_active boolean,pin_hash text);
    grant select on all tables in schema public to app_tenant_runtime;
    grant update on orders,hotel_staff_access to app_tenant_runtime;
  `);
  await pool.query(fs.readFileSync(path.join(__dirname,"../supabase/migrations/20261221070952_cashier_day_close.sql"),"utf8"));
  await pool.query(fs.readFileSync(path.join(__dirname,"../supabase/migrations/20261221073422_pos_tender_corrections.sql"),"utf8"));
  await pool.query(fs.readFileSync(path.join(__dirname,"../supabase/migrations/20261223064401_stay_folios.sql"),"utf8"));
  const a={keys:[randomUUID(),"71","fixture"],actor:"7",name:"Demo",owner:true,types:["food","rooms","combined"]};
  const b={...a,keys:[randomUUID(),"72","fixture-two"]};
  const cashier={...a,actor:"8",owner:false};
  async function run(ctx,fn) {
    const db=await pool.connect();
    try {
      await db.query("begin; set local role app_tenant_runtime");
      await db.query("select set_config('app.tenant_id',$1,true),set_config('app.property_id',$2,true)",ctx.keys.slice(0,2));
      const result=await fn(db);
      await db.query("commit");
      return result;
    } catch(error) { await db.query("rollback");throw error; }
    finally {db.release();}
  }
  await pool.query(`insert into orders(tenant_id,property_id,hotel_slug,id,parent_order_id)
    select $1,$2,$3,i,case when i in (2,3) then '1' end from generate_series(1,10)i`,a.keys);
  await pool.query(`update orders set payment_status='paid',paid_at=now() where id=3;
    update orders set room_service_charge_to_room=true where id=4;
    update orders set payment_gateway='razorpay' where id=5;
    update orders set status='cancelled' where id=6;`);
  const exec=fn=>run(a,fn);
  const open={action:"open",id:randomUUID(),opening:5000};
  const q=(id="1",family=true)=>exec(db=>quote(db,a,id,family));
  const cash=amount=>({amount,method:"cash"});
  const payment=(preview,parts)=>({receipt:randomUUID(),stamp:preview.stamp,parts});
  const record=(v,id="1",family=true)=>exec(db=>collect(db,a,id,family,v));
  const current=()=>exec(db=>shifts(db,a)).then(rows=>rows[0]);
  await t.test("unique open shift, immutable preview, reject foreign, room, gateway and cancelled orders",async()=>{
    const old=await q();
    assert.equal((await exec(db=>shiftAction(db,a,open))).expected,5000);
    await assert.rejects(exec(db=>shiftAction(db,a,{...open,id:randomUUID()})),/already/);
    await assert.rejects(record(payment(old,[cash(old.total)])),/changed/);
    for (const id of ["4","5","6"]) await assert.rejects(q(id,false),/manual/);
    await assert.rejects(run(b,db=>quote(db,b,"1",true)),/not found/);
    assert.deepEqual(await run(cashier,db=>shifts(db,cashier)),[]);
  });
  const bill=await q();
  const parts=[cash(1100),{amount:906,method:"upi",reference:"Q9"}];
  await t.test("reject underpayment, overpayment, negative or duplicate tenders and extra keys",async()=>{
    assert.equal(bill.total,2006);
    for(const lines of [[cash(2007)],[cash(2005)],[cash(-1)],[cash(1003),cash(1003)]])
      await assert.rejects(record(payment(bill,lines)));
    await assert.rejects(record({...payment(bill,parts),tenant_id:b.keys[0]}));
    assert.equal((await current()).orders,0);
  });
  await t.test("two concurrent table collections commit once, skip paid, replay safely",async()=>{
    const v=payment(bill,parts);
    const results=await Promise.all([record(v),record(v)]);
    assert.equal(results.filter(r=>r.replay).length,1);
    assert.equal(results[0].rows.length,2);
    await assert.rejects(record({...v,parts:[cash(2006)]}),/already/);
    assert.equal((await current()).expected,6100);
    const single=await q("7",false);
    const race=await Promise.allSettled([record(payment(single,[cash(1003)]),"7",false),
      record(payment(single,[cash(1003)]),"7",false)]);
    assert.equal(race.filter(r=>r.status==="fulfilled").length,1);
  });
  await t.test("RLS and grants protect even unfiltered reads, insert, delete, update",async()=>{
    assert.equal((await run(b,db=>db.query("select * from pos_collections"))).rowCount,0);
    await assert.rejects(run(b,db=>db.query("insert into pos_shifts(tenant_id,property_id,hotel_slug,cashier_id,cashier_name,opening_minor) values($1,$2,$3,8,'fake',0)",a.keys)),/row-level/);
    await assert.rejects(exec(db=>db.query("delete from pos_collections")),/permission/);
    assert.equal((await pool.query("select has_table_privilege('anon','pos_collections','SELECT') as allowed")).rows[0].allowed,false);
  });
  const read=(type,date)=>exec(db=>day(db,a,{type,...(date?{date}:{})}));
  const sign=(view,note="Checked")=>({stage:view.stage,date:view.date,type:view.type,stamp:view.stamp,note,
    ...(view.stage==="daily"?{actual:view.result.net}:{})});
  const save=value=>exec(db=>day(db,a,value,true));
  await t.test("active shift blocks close, stale counts rejected, variance note and permanent handover",async()=>{
    const view=await read("food");
    await assert.rejects(save(sign(view)),/open POS/);
    const active=await current();
    const close={action:"close",id:active.id,stamp:active.stamp,counted:7000,note:""};
    await assert.rejects(run(cashier,db=>shiftAction(db,cashier,close)),/not found/);
    await assert.rejects(exec(db=>shiftAction(db,a,{...close,stamp:"0".repeat(64)})),/preview/);
    await assert.rejects(exec(db=>shiftAction(db,a,close)),/Explain/);
    assert.equal((await exec(db=>shiftAction(db,a,{...close,note:"Training"}))).variance,-103);
    assert.equal((await exec(db=>db.query("update pos_shifts set closed_at=now()"))).rowCount,0);
  });
  await t.test("daily counts, owner-only close, late receipt triggers revision, historic snapshot preserved",async()=>{
    const s=await read("food");
    assert.equal(s.result.net.cash,2103);
    assert.equal(s.result.net.upi,906);
    assert.equal(s.result.net.other,1003);
    await assert.rejects(save(sign(s,"")),/Explain/);
    await assert.rejects(run(cashier,db=>day(db,cashier,sign(s),true)),/access/);
    assert.equal((await save(sign(s))).revision,1);
    assert.equal((await save(sign(s))).replay,true);
    const late=await q("8",false);
    await record(payment(late,[{method:"card",amount:1003}]),"8",false);
    const changed=await read("food");
    assert.equal(changed.stale,true);
    assert.equal(changed.result.offShift,1003);
    assert.equal((await save(sign(changed))).revision,2);
    assert.equal((await read("food")).history.length,2);
    assert.equal((await run(b,db=>db.query("select * from property_day_closes"))).rowCount,0);
  });
  await t.test("hotel day boundaries, checkout food once, TEST isolation, room refunds and night audit",async()=>{
    const at="'2025-05-13 18:30Z'";
    for(const sql of [
      "insert into rooms values($1,$2,$3,true)",
      "insert into room_bookings values($1,$2,$3,2,1,'2025-05-14','2025-05-16','checked_in',"+at+",null,120,200)",
      "insert into room_booking_payments values($1,$2,$3,1,2,"+at+",100,'cash','checkout_payment','paid')",
      "insert into room_booking_payments values($1,$2,$3,2,2,'2025-05-14 18:30Z',90,'cash','booking_advance','paid')",
      "insert into room_checkout_receipts values($1,$2,$3,1,2,"+at+",50,'cash','paid')",
      "insert into room_booking_refunds values($1,$2,$3,1,2,"+at+",10,'upi','completed')",
      "insert into orders(tenant_id,property_id,hotel_slug,id,paid_at,payment_gateway,payment_metadata,payment_status) values($1,$2,$3,99,"+at+",'razorpay','{\"keyId\":\"rzp_test_fixture\"}','paid')"
    ]) await pool.query(sql,a.keys);
    const view=await read("combined","2025-05-14");
    assert.equal(view.result.total,14000);
    assert.equal(view.result.test,1003);
    assert.equal(view.result.stay.occupied,1);
    assert.equal((await read("rooms",view.date)).result.total,9000);
    await save(sign(view));
    const preview=await read("combined",view.date);
    assert.equal(preview.stage,"night");
    await save(sign(preview));
    assert.equal((await read("combined",view.date)).stage,null);
    const today=await read("rooms");
    await save(sign(today));
    await assert.rejects(save(sign(await read("rooms"))),/midnight/);
  });
  await t.test("a normal next-day checkout does not reopen yesterday, but a late receipt does",async()=>{
    const date="2025-05-14";
    await pool.query("update room_bookings set checked_out_at='2025-05-15 05:30Z',booking_status='checked_out',balance_amount=0 where id=2");
    const signed=await read("combined",date);
    assert.equal(signed.stage,null);
    assert.equal(signed.result.stay.inHouseDue,12000);
    assert.equal(signed.result.stay.occupied,1);
    assert.equal(signed.history.length,2);
    await pool.query("insert into room_booking_payments values($1,$2,$3,4,2,'2025-05-14 07:00Z',1,'cash','additional_advance','paid')",a.keys);
    const changed=await read("combined",date);
    assert.equal(changed.stale,true);
    assert.equal(changed.stage,"daily");
    assert.equal(changed.result.total,14100);
  });
  await t.test("legacy missing statuses appear for review, never as money received",async()=>{
    await pool.query(`insert into orders(tenant_id,property_id,hotel_slug,id,created_at,status,payment_status)
      select $1,$2,$3,i,'2025-04-10 06:00:00Z',
      case i when 51 then 'payment_failed' when 52 then 'paid_history' when 53 then 'cancelled'
        when 54 then 'payment_pending' else 'completed' end,null from generate_series(50,54)i`,a.keys);
    const view=await read("food","2025-04-10");
    assert.equal(view.result.unpaid,1003);
    assert.equal(view.result.unverified,1003);
    assert.equal(view.result.total,0);
    assert.equal(view.result.issues.length,1);
    assert.match(view.result.issues[0],/Order #50 .*missing payment status/);
  });
  await t.test("unverified legacy COD uses normal value in day review without creating receipts",async()=>{
    for(const ctx of [a,b]) await pool.query(`insert into orders(tenant_id,property_id,hotel_slug,id,created_at,
      payment_status,payment_method,items,totals)
      select $1,$2,$3,i,'2025-04-12 06:00:00Z',null,case when i=81 then 'UPI' else 'COD' end,
        '[{"qty":2,"price":50}]'::jsonb,
        '{"subtotal":100,"gst":5,"normalTotal":105,"gpayFinalTotal":95,"gpayDiscount":10}'::jsonb
      from generate_series($4::integer,$5::integer)i`,[...ctx.keys,...(ctx===a?[80,81]:[82,82])]);
    const view=await read("food","2025-04-12");
    assert.equal(view.result.unpaid,20000);
    assert.equal(view.result.unverified,20000);
    assert.equal(view.result.total,0);
    assert.equal(view.result.entries.length,0);
    assert.equal(view.result.issues.length,2);
    const source=await pool.query("select payment_status,totals from orders where id=80");
    assert.equal(source.rows[0].payment_status,null);
    assert.equal(source.rows[0].totals.gpayFinalTotal,95);
  });
  await t.test("collection report uses actual tenders on payment date, excluding unpaid and TEST rows",async()=>{
    const {foodMethods}=require("../utils/property-day-close");
    const view=await read("food");
    const rows=await exec(db=>foodMethods(db,a,{range:"today"}));
    const {reportCollections}=require("../utils/property-day-close");
    const period=require("../utils/business-registers").reportPeriod({range:"today"});
    for (const type of ["food","rooms"]) {
      const report=await exec(db=>reportCollections(db,a,period,type));
      const result=(await read(type)).result;
      assert.equal(report.daily.reduce((s,r)=>s+Math.round(r.total*100),0),result.total);
      assert.equal(report.byMethod.reduce((s,r)=>s+Math.round(r.revenue*100),0),result.total);
      assert.equal(report.excludedTest*100,result.test);
      assert(!JSON.stringify(report).includes("reference"));
    }
    assert.deepEqual(Object.fromEntries(rows.map(r=>[r.key,r.revenue])),{cash:21.03,upi:9.06,card:10.03,other:10.03});
    assert.equal(rows.reduce((s,r)=>s+Math.round(r.revenue*100),0),view.result.total);
    const old=await exec(db=>foodMethods(db,a,{range:"custom",from:"2025-05-14T00:00:00.000Z",to:"2025-05-15T00:00:00.000Z"}));
    assert.deepEqual(old.map(r=>[r.key,r.revenue]),[["cash",50]]);
  });
  await t.test("owner reauthentication, audited correction, closed drawer, stale, replay, reversal and RLS",async()=>{
    const {adjust,receipt}=require("../utils/pos-adjustments");
    const {foodMethods}=require("../utils/property-day-close");
    const bcrypt=require("bcryptjs"),pin="739154";
    await pool.query("insert into hotel_staff_access values($1,$2,$3,7,'owner',true,$4)",[...a.keys,await bcrypt.hash(pin,4)]);
    const details=()=>exec(db=>receipt(db,a,"1"));
    const change={requestId:randomUUID(),action:"correct",reason:"Recorded cash instead of UPI",currentPin:pin,
      revision:0,parts:[{method:"upi",amount:1003}]};
    const apply=(data,ctx=a,id="1")=>run(ctx,db=>adjust(db,ctx,id,data));
    await assert.rejects(apply(change,cashier),/owner/i);
    await assert.rejects(apply({...change,currentPin:"123456"}),/PIN/);
    await assert.rejects(apply({...change,parts:[cash(1002)]}),/balance/);
    await assert.rejects(apply({...change,reason:""}));
    await assert.rejects(apply(change,a,"5"),/receipt/i);
    const race=await Promise.allSettled([apply(change),apply({...change,requestId:randomUUID()})]);
    assert.equal(race.filter(r=>r.status==="fulfilled").length,1);
    const first=race.find(r=>r.status==="fulfilled").value;
    assert.equal(first.revision,1);
    assert.equal(first.parts[0].method,"upi");
    const same=await apply({...change,requestId:first.history[0].requestId});
    assert.equal(same.revision,1);
    await assert.rejects(apply({...change,requestId:randomUUID()}),/changed/);
    assert.equal((await details()).original[0].method,"cash");
    assert.equal((await current()).expected,7103);
    assert.equal((await current()).cashAdjustment,-1003);
    const corrected=await read("food");
    assert.equal(corrected.stale,true);
    assert.equal(corrected.result.net.cash,1100);
    assert.equal(corrected.result.net.upi,1909);
    assert.equal(corrected.result.shifts[0].cashAdjustment,-1003);
    assert.equal((await exec(db=>foodMethods(db,a,{range:"today"}))).find(r=>r.key==="upi").revenue,19.09);
    await save(sign(corrected));
    assert.equal((await run(b,db=>db.query("select * from pos_tender_corrections"))).rowCount,0);
    await assert.rejects(exec(db=>db.query("update pos_tender_corrections set reason='rewrite'")),/permission/);
    const reverse=await apply({requestId:randomUUID(),action:"reverse",reason:"Undo original entry correction",revision:1,currentPin:pin});
    assert.equal(reverse.revision,2);
    assert.deepEqual(reverse.parts,reverse.original);
    assert.equal(reverse.history.length,2);
    assert.equal((await read("food")).result.net.cash,2103);
    assert.equal((await read("food")).stale,true);
    assert.equal((await pool.query("select payment_method from orders where id=1")).rows[0].payment_method,"COD");
    assert.equal(JSON.stringify(reverse).includes(pin),false);
  });
  await t.test("open shift reflects a corrected split and rejects its previous close preview",async()=>{
    const {adjust}=require("../utils/pos-adjustments");
    await exec(db=>shiftAction(db,a,{...open,id:randomUUID()}));
    const live=await q("9",false);
    await record(payment(live,[cash(1003)]),"9",false);
    const s=await current();
    assert.equal(s.expected,6003);
    await exec(db=>adjust(db,a,"9",{requestId:randomUUID(),action:"correct",reason:"Card plus cash",
      revision:0,currentPin:"739154",parts:[cash(503),{method:"card",amount:500}]}));
    assert.equal((await current()).expected,5503);
    await assert.rejects(exec(db=>shiftAction(db,a,{id:s.id,action:"close",stamp:s.stamp,counted:6003,note:""})),/preview/);
  });
  await t.test("HTTP scope, report type and role checks against restricted Postgres",async()=>{
    process.env.NODE_ENV="test";
    process.env.SUPABASE_URL="https://example.invalid";
    process.env.SUPABASE_SERVICE_ROLE_KEY=randomUUID();
    process.env.JWT_SECRET=randomUUID();
    const {buildCashierRouter}=require("../routes/staff-cashier");
    const {attachTenantRequestContext}=require("../utils/tenant-request-context");
    const {normalizeHotelFeatureConfig}=require("../utils/hotel-feature-settings");
    const express=require("express"),app=express();
    app.use(express.json());
    let rights=["collect"],pms=true,pos=true;
    const auth=(req,res,next)=>{
      const [tenantId,propertyId,propertySlug]=a.keys;
      attachTenantRequestContext(req,{tenantId,propertyId,propertySlug,source:"staff_jwt_hotel"});
      req.staffUser={displayName:"Demo",access:{rights}};
      req.authPrincipal={tenant_id:tenantId,property_id:propertyId,principal_type:"hotel_staff",
        hotel_slug:propertySlug,principal_id:"7",role:"staff"};
      req.staffHotelSlug=propertySlug;
      req.staffRole="staff";
      req.authSession={session_id:randomUUID()};
      req.staffPlan={allowed:true,managed:true,commercialActive:false,capabilities:{pms,pos,reporting:true}};
      next();
    };
    const features=async()=>normalizeHotelFeatureConfig({enableFoodModule:true,enableFoodReports:true,enableRoomModule:true,enableRoomReports:true});
    app.use("/api/staff/cashier",buildCashierRouter({auth,features,transaction:(ctx,fn)=>exec(fn)}));
    const server=app.listen(0,"127.0.0.1");
    try {
      await new Promise(resolve=>server.once("listening",resolve));
      const get=(route,options)=>fetch("http://127.0.0.1:"+server.address().port+"/api/staff/cashier/"+route,options);
      const visible=(await (await get("receipt/1")).json()).receipt;
      assert.equal(visible.parts[0].amount,1003);
      assert.equal(visible.history,undefined);
      assert.equal((await get("receipt/1/correct",{method:"POST",headers:{"content-type":"application/json"},body:"{}"})).status,403);
      assert.equal((await get("day?type=rooms")).status,403);
      assert.equal((await get("quote/9")).status,409);
      assert.equal((await get("quote/10")).status,200);
      pos=false;
      assert.equal((await get("quote/9")).status,403);
      rights=["reports"];
      assert.equal((await get("day?type=rooms")).status,200);
      assert.equal((await get("receipt/1")).status,403);
      pms=false;
      assert.equal((await get("day?type=rooms")).status,403);
    } finally {server.close();}
  });
});
