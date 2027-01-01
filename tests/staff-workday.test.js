"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),{randomUUID}=require("node:crypto");
const {Pool}=require("pg");
const {calculate,calendar}=require("../utils/staff-payroll");
const {price}=require("../utils/staff-approvals");
const digest=require("../utils/staff-digest");
const totals={subtotal:100,normalTotal:105,total:105,gstPercent:5,gst:5,gstPrecision:2,deliveryCharge:0};
test("rate and time use integer minor amounts, including overtime and the weekly rest day",()=>{
  const r=calculate([{date:"2025-01-05",action:"out",details:{minutes:120}},
    {date:"2025-01-06",action:"out",details:{minutes:540}},
    {action:"advance",details:{amount:5050}}],{daily:80000,hours:8,overtime:15000,off:0},"2025-01");
  assert.equal(r.net,119950);
});
test("discount uses original GST precision and prevents stacking",()=>{
  const p=price({order_source:"staff",totals},{kind:"discount",amount:1050});
  assert.equal(p.total,93.98);
  assert.throws(()=>price({order_source:"staff",totals:p},{kind:"discount",amount:100}));
  assert.equal(price({order_source:"staff",totals},{kind:"complimentary"}).total,0);
});
test("isolated PostgreSQL 17 staff workday",{skip:!process.env.CASHIER_PG_PASSWORD},async t=>{
  const config={host:"127.0.0.1",port:57419,user:"postgres",database:"postgres",ssl:false,
    password:process.env.CASHIER_PG_PASSWORD};
  const admin=new Pool(config),database="fixture_"+randomUUID().replaceAll("-","");
  await admin.query("create database "+database);
  const pool=new Pool({...config,database});
  t.after(async()=>{await pool.end();await admin.query("drop database "+database);await admin.end();});
  for(const name of ["saas_control_owner","anon","authenticated","service_role","app_tenant_runtime"]) {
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
  const a={keys:[randomUUID(),"71","fixture"],actor:"7",pos:true,food:true,rooms:false,rights:[],name:"Demo",owner:true,types:["food"]};
  const b={...a,keys:[randomUUID(),"72","fixture-two"]};
  const cashier={...a,actor:"8",owner:false,rights:["bill","orders","cancel"]};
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
  process.env.NODE_ENV="test";
  process.env.SUPABASE_URL="https://example.invalid";
  process.env.SUPABASE_SERVICE_ROLE_KEY=randomUUID();
  process.env.JWT_SECRET=randomUUID();
  const api=require("../routes/staff-workday");
  await pool.query(`
    alter table hotel_staff_access add column display_name text default 'Team';
    alter table orders add column order_source text default 'staff',add column kitchen_status text default 'new',
      add column room_booking_id bigint;
    create table hotel_profiles(${scope},owner_whatsapp_number text);
    create table hotel_notification_settings(${scope},owner_email text);
    create table menu_items(${scope},item_id bigint,price numeric,name text,is_archived boolean);
    grant select on all tables in schema public to app_tenant_runtime;
    create schema saas_control;
    grant usage on schema saas_control to app_tenant_runtime;
    create table tenants(id uuid,status text);
    create table hotels(tenant_id uuid,id bigint,is_active boolean,slug text default 'private-fixture');
    create table saas_control.tenant_lifecycle(tenant_id uuid,property_id bigint,business_type text,state text);
    create table saas_control.subscriptions(tenant_id uuid,contract_id int,status text,period_ends_at timestamptz,grace_ends_at timestamptz);
    create table saas_control.contracts(tenant_id uuid,id int,snapshot jsonb);
    create table saas_control.runtime_config(enabled boolean);
    create function saas_control.private_demo_eligible(uuid,bigint,text) returns boolean
      language sql as 'select $3=''private-fixture''';
    create function saas_control.commercial_window_allowed(text,timestamptz,timestamptz,timestamptz) returns boolean
      language sql as 'select $1=''active''';
    grant usage,create on schema saas_control to saas_control_owner;
    grant select on all tables in schema saas_control,public to saas_control_owner;
    insert into saas_control.runtime_config values(true);
  `);
  for(const name of ["20261223060204_property_operations","20270101062151_staff_workday","20270101063905_staff_workday_scope","20270101064754_workday_private_reports"])
    await pool.query(fs.readFileSync(path.join(__dirname,"../supabase/migrations/"+name+".sql"),"utf8"));
  const pin=randomUUID();
  await pool.query(`insert into hotel_staff_access(tenant_id,property_id,hotel_slug,id,role,is_active,pin_hash)
    values($1,$2,$3,7,'owner',true,$4),($1,$2,$3,8,'staff',true,null),($1,$2,$3,9,'staff',true,null)`,
    [...a.keys,require("bcryptjs").hashSync(pin,4)]);
  await pool.query(`insert into orders(tenant_id,property_id,hotel_slug,id,totals) select $1,$2,$3,i,$4 from generate_series(1,6)i`,[...a.keys,totals]);
  const update=(c,fields)=>run(c,db=>api.write(db,c,{id:randomUUID(),...fields}));
  const view=(c,tab,args={})=>run(c,db=>api.read(db,c,{tab,...args}));
  const request=(kind,order,more={})=>({id:randomUUID(),action:"request",request:{kind,order,note:"Service issue",...more}});
  const decide=(entry,decision="approved")=>({action:"decide",entry,decision,note:"Reviewed by owner"});
  const rules={action:"policy",cancel:true,discount:true,limit:500,complimentary:true,expense:true,
    summary:true,time:"00:00",email:false,whatsapp:false,currentPin:pin,version:null,emailTo:null,whatsappTo:null};
  await t.test("rules default off, reject staff, wrong PIN and stale settings",async()=>{
    assert.deepEqual((await view(cashier,"requests")).kinds,[]);
    await assert.rejects(update(cashier,rules),/Owner/);
    await assert.rejects(update(a,{...rules,currentPin:"wrong"}),/PIN/);
    await update(a,rules);
    await assert.rejects(update(a,rules),/changed/);
  });
  await t.test("single punch, owner correction, salary lock and proof",async()=>{
    const punches=await Promise.allSettled([update(cashier,{action:"in"}),update(cashier,{action:"in"})]);
    assert.equal(punches.filter(v=>v.status==="fulfilled").length,1);
    await update(cashier,{action:"out"});
    await assert.rejects(update(cashier,{action:"out"}));
    await update(cashier,{action:"in"});
    const open=(await view(a,"pay",{staff:"8"})).pay.active;
    const missed={action:"closePunch",staff:"8",month:open.date.slice(0,7),entry:open.id,minutes:30,note:"Register"};
    await assert.rejects(update(cashier,missed));
    await update(a,missed);
    await assert.rejects(update(a,missed));
    await assert.rejects(view(cashier,"pay",{staff:"9"}));
    const period={staff:"8",month:"2025-01"};
    const adj={action:"adjust",...period,date:"2025-01-06",minutes:510,note:"Manual register"};
    await assert.rejects(update(cashier,adj));
    await update(a,adj);
    await update(a,{action:"terms",...period,daily:80000,hours:8,overtime:10000,off:0});
    const {pay}=await view(cashier,"pay",period);
    assert.equal(pay.net,85000);
    const id=randomUUID();
    await update(a,{action:"finalize",id,...period,stamp:pay.stamp});
    await assert.rejects(update(a,adj));
    await update(a,{action:"paid",...period,entry:id,note:"QA reference"});
    assert.ok((await view(cashier,"pay",period)).pay.paid);
    const adv={action:"advance",staff:"8",month:calendar().slice(0,7),amount:1010,note:"QA advance",id:randomUUID()};
    await update(a,adv);
    assert.equal((await update(a,adv)).replay,true);
    await update(a,{action:"voidAdvance",staff:"8",month:adv.month,entry:adv.id,note:"Correction"});
    const current=(await view(cashier,"pay")).pay;
    assert.equal(current.advance,0);
    const stop={action:"clearTerms",staff:"8",month:current.period,stamp:current.stamp};
    await assert.rejects(update(cashier,stop),/Owner/);
    await update(a,stop);
    assert.equal((await view(cashier,"pay")).pay.terms,null);
    assert.equal((await view(cashier,"pay",period)).pay.net,85000);
  });
  await t.test("cancel, discount limit, complimentary, stale order, cross-property, duplicate and finalized guards",async()=>{
    const pending=request("cancel","1");
    await update(cashier,pending);
    await assert.rejects(update(cashier,decide(pending.id)));
    await assert.rejects(update(b,decide(pending.id)));
    await update(a,decide(pending.id));
    assert.equal((await pool.query("select status from orders where id=1")).rows[0].status,"cancelled");
    await assert.rejects(update(a,decide(pending.id)));
    const stale=request("discount","2",{amount:1100});
    await update(cashier,stale);
    await pool.query("update orders set order_version=2 where id=2");
    await assert.rejects(update(a,decide(stale.id)),/changed/);
    await update(a,decide(stale.id,"rejected"));
    assert.ok((await update(cashier,request("discount","3",{amount:500}))).automatic);
    await assert.rejects(update(cashier,request("discount","3",{amount:100})));
    const followup=request("cancel","3");
    await update(cashier,followup);
    await update(a,decide(followup.id));
    assert.equal((await pool.query("select status from orders where id=3")).rows[0].status,"cancelled");
    await pool.query("update orders set kitchen_status='ready' where id=6");
    await assert.rejects(update(cashier,request("cancel","6")),/kitchen stage/);
    const free=request("complimentary","4");
    await update(cashier,free);
    await update(a,decide(free.id));
    const {quote,collect}=require("../utils/pos-cashier");
    await assert.rejects(run(cashier,db=>quote(db,cashier,"4",false)),/Complete service/);
    await pool.query("update orders set status='completed',billing_status='billed',bill_number='QA' where id=4");
    const zero=await run(cashier,db=>quote(db,cashier,"4",false));
    assert.equal(zero.total,0);
    const close=()=>run(cashier,db=>collect(db,cashier,"4",false,{stamp:zero.stamp,receipt:randomUUID(),complimentary:true}));
    assert.equal((await close()).rows[0].payment_status,"paid");
    await assert.rejects(close());
    assert.equal((await pool.query("select * from pos_collections where order_id=4")).rowCount,0);
    assert.deepEqual((await pool.query("select totals from orders where id in(3,4) order by id")).rows.map(x=>x.totals.total),[99.75,0]);
    await pool.query("update orders set billing_status='billed' where id=5");
    await assert.rejects(update(cashier,request("cancel","5")));
    await assert.rejects(update({...cashier,rights:[]},request("cancel","6")));
    await assert.rejects(update({...cashier,pos:false},request("discount","6",{amount:1})));
  });
  await t.test("expense only posted once after decision and included in summary",async()=>{
    const v={action:"request",id:randomUUID(),request:{kind:"expense",category:"Tea",amount:3050,method:"cash",note:"QA tea"}};
    await update(cashier,v);
    await update(a,decide(v.id));
    await assert.rejects(update(a,decide(v.id)));
    assert.equal((await view(a,"summary")).preview.expenses,3050);
    await assert.rejects(view(cashier,"summary"));
    await assert.rejects(view(cashier,"rules"));
  });
  await t.test("worker checks subscription, claims once, no duplicate delivery and tenant RLS",async()=>{
    const [tid,pid]=a.keys;
    for(const [sql,params] of [
      ["insert into tenants values($1,'active')",[tid]],["insert into hotels values($1,$2,true)",[tid,pid]],
      ["insert into saas_control.tenant_lifecycle values($1,$2,'restaurant','approved_for_test')",[tid,pid]],
      ["insert into saas_control.contracts values($1,1,$2)",[tid,{capabilities:{reporting:true,pos:true}}]],
      ["insert into saas_control.subscriptions values($1,1,'active',now(),now())",[tid]]
    ])await pool.query(sql,params);
    const caps=()=>run(a,async db=>(await db.query("select saas_control.staff_digest_access() as value")).rows[0].value);
    assert.equal((await caps()).private,false);
    await pool.query("update hotels set is_active=false,slug='inactive-property'");
    assert.equal(await caps(),null);
    await pool.query("update hotels set slug='private-fixture'");
    assert.equal((await caps()).private,true);
    const claims=await Promise.all([1,2].map(()=>run(a,db=>digest.claim(db,a))));
    const job=claims.find(Boolean);
    assert.equal(claims.filter(Boolean).length,1);
    assert.deepEqual(job.channels,[]);
    assert.equal((await view(a,"summary")).history.length,1);
    await run(b,async db=>{
      for(const table of ["staff_digest","staff_digest_schedule","staff_approvals","staff_day_log"])
        assert.equal((await db.query("select * from public."+table)).rowCount,0);
    });
    await pool.query("update saas_control.subscriptions set status='suspended';update staff_digest_schedule set due_at=now()");
    assert.equal(await run(a,db=>digest.claim(db,a)),undefined);
  });
  await t.test("delivery pins recipients, skips changed destinations, records provider uncertainty",async()=>{
    const {hash}=require("../utils/pos-cashier");
    const {version}= (await view(a,"rules")).policy;
    const to="owner@example.invalid";
    // Fake contacts and transport only. No network or payment calls.
    await pool.query(`update staff_day_log set details=details||$1::jsonb where action='policy'`,
      [{email:true,emailHash:hash(to),whatsapp:true,whatsappHash:hash("919999999999")}]);
    const r=(await view(a,"summary")).history[0].report;
    const sent=[];
    await digest.deliver(a,{channels:["email","whatsapp"],r,version},(_,fn)=>run(a,fn),async(k,address,text)=>{
      sent.push([k,address]);assert.match(text,/Sales before tax/);throw Error("Timeout");
    },async()=>({email:to,emailReady:true,whatsapp:"918888888888",whatsappReady:true}));
    assert.deepEqual(sent,[["email",to]]);
    assert.deepEqual((await view(a,"summary")).history[0].delivery,{email:"Check provider",whatsapp:"Blocked"});
  });
  await t.test("HTTP enforces owner and staff workday scopes",async()=>{
    const {attachTenantRequestContext}=require("../utils/tenant-request-context");
    const {normalizeHotelFeatureConfig}=require("../utils/hotel-feature-settings");
    const express=require("express"),app=express();
    app.use(express.json());
    let actor=cashier;
    const auth=(req,res,next)=>{
      const [tenantId,propertyId,propertySlug]=a.keys;
      attachTenantRequestContext(req,{tenantId,propertyId,propertySlug,source:"staff_jwt_hotel"});
      req.staffUser={displayName:"Demo",access:{rights:actor.rights}};
      req.staffRole=actor.owner?"owner":"staff";
      req.authPrincipal={tenant_id:tenantId,property_id:propertyId,principal_type:"hotel_staff",
        hotel_slug:propertySlug,principal_id:actor.actor,role:req.staffRole};
      req.staffHotelSlug=propertySlug;
      req.authSession={session_id:randomUUID()};
      req.staffPlan={allowed:true,managed:true,commercialActive:false,capabilities:{pms:false,pos:true,reporting:true}};
      next();
    };
    const features=async()=>normalizeHotelFeatureConfig({enableFoodModule:true,enableFoodReports:true});
    app.use("/api/staff/workday",api.buildWorkdayRouter({auth,features,transaction:(ctx,fn)=>run(a,fn)}));
    const server=app.listen(0,"127.0.0.1");
    try {
      await new Promise(resolve=>server.once("listening",resolve));
      const base="http://127.0.0.1:"+server.address().port;
      const get=tab=>fetch(base+"/api/staff/workday?tab="+tab);
      assert.equal((await get("summary")).status,403);
      assert.equal((await get("pay&staff=9")).status,403);
      assert.equal((await get("pay")).status,200);
      actor=a;
      assert.equal((await get("summary")).status,200);
      assert.equal((await get("rules")).status,200);
    }finally{server.close();}
  });
});
