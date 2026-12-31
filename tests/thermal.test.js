"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs");
const {randomUUID:id}=require("node:crypto");
const {Pool}=require("pg");
const {kitchen,receipt}=require("../utils/thermal-slips");
const {kitchenRounds,needsRoundLookup}=require("../utils/kitchen-rounds");
test("staff history keeps joined QR additions even without a POS sequence on the invoice lines",async()=>{
 const ref="qr-extra";
 const ticket={id:362,order_type:"dine-in",status:"cancelled",items:[
   {name:"Tea",qrSubmissionReference:"first"},{name:"Dosa",qrSubmissionReference:ref}
 ]};
 const rounds=[{sequence_number:2,status:"new",items:[{name:"Dosa",qrSubmissionReference:ref}]}];
 assert.equal(needsRoundLookup(ticket),true);
 assert.equal(needsRoundLookup({...ticket,items:[{orderRoundSequence:2}]}),true);
 assert.equal(needsRoundLookup({...ticket,items:[null,{name:"Tea"}]}),false);
 assert.equal(needsRoundLookup({...ticket,order_type:"standard"}),false);
 const src=fs.readFileSync(__dirname+"/../routes/staff.js","utf8");
 const context={getTenantRequestScope:()=>({}),decodeOrderHistory:value=>value};
 require("node:vm").runInNewContext(src.slice(src.indexOf("async function readScopedStaffOrders("),
   src.indexOf("function canReadScopedStaffOrders(")),context);
 const req={dashboardRead:{limit:120,orders:[{ticket,rounds}]}};
 const snapshot=await context.readScopedStaffOrders(req,{hotelSlug:"qa",limit:120});
 const history=kitchenRounds({...snapshot.orders[0],_orderRounds:snapshot.rounds.get("362")});
 assert.deepEqual(history.items.map(i=>i.orderRoundSequence),[undefined,2]);
 assert.equal(history.rounds[0].status,"cancelled");
});
test("QR rounds split identical dishes by submission, and full cancellation closes all KDS tickets without rewriting history",()=>{
 const items=[{name:"Tea",qrSubmissionReference:"a"},{name:"Tea",qrSubmissionReference:"b"}];
 const rounds=[{sequence_number:2,status:"new",items:[items[1]]}];
 const original={status:"new",kitchen_status:"served",items,_orderRounds:rounds};
 const board=kitchenRounds(original);
 assert.deepEqual(board.items.map(item=>item.orderRoundSequence),[undefined,2]);
 assert.equal(board.rounds[0].status,"new");
 assert.equal(kitchenRounds({...original,status:"cancelled"}).rounds[0].status,"cancelled");
 assert.equal(rounds[0].status,"new");
 assert.equal(items[1].orderRoundSequence,undefined);
});
test("KOT minimises data, prints removals, separates add-ons and excludes payment holds",()=>{
 const base={id:"34",seq:1,items:[{name:"Tea",qty:3,price:22},{name:"Milk",qty:1,orderRoundSequence:2}],customer_name:"SECRET",note:"\x1bno sugar"};
 const a=kitchen(base);
 assert.deepEqual(a.slip.items.map(x=>x.name),["Tea"]);
 assert.doesNotMatch(JSON.stringify(a),/SECRET|price|Milk|u001b/);
 assert.equal(kitchen({...base,seq:2}).kind,"ADD-ON");
 assert.equal(kitchen({...base,status:"payment_pending"}),null);
 assert.equal(kitchen({...base,status:"payment_failed"}),null);
 assert.match(kitchen({...base,items:[{name:"Tea",qty:1}]},a).slip.lines.join(" "),/CANCEL 2 x Tea/);
 assert.equal(kitchen({...base,stage:"cancelled"},a).kind,"CANCEL");
 assert.throws(()=>receipt({snapshot_json:{provisional:true}}));
});
test("Actual queued dispatch, tenant RLS, pair, run, deduplicate, correct, cancel, QR, gateway, counter, retry and revoke",
 {skip:!process.env.CASHIER_PG_PASSWORD},async t=>{
 Object.assign(process.env,{NODE_ENV:"test",SUPABASE_URL:"https://example.invalid",SUPABASE_SERVICE_ROLE_KEY:id(),JWT_SECRET:id()});
 const {manage,device,printKot,counter,status}=require("../routes/staff-printing");
 const cfg={host:"127.0.0.1",port:57419,user:"postgres",database:"postgres",ssl:false,password:process.env.CASHIER_PG_PASSWORD};
 const admin=new Pool(cfg),database="fixture_"+id().replaceAll("-","");
 await admin.query("create database "+database);
 const pool=new Pool({...cfg,database});
 t.after(async()=>{await pool.end();await admin.query("drop database "+database);await admin.end();});
 const keys=[id(),"1","test-inn"],c={keys,owner:true,actor:"7"};
 const cols="tenant_id uuid,property_id bigint,hotel_slug text";
 for(const role of ["anon","authenticated","service_role","app_tenant_runtime","saas_control_owner"])
   if(!(await pool.query("select from pg_roles where rolname=$1",[role])).rowCount)await pool.query("create role "+role);
 await pool.query(`
 create schema saas_control authorization saas_control_owner;
 grant usage on schema saas_control to app_tenant_runtime;
 create table saas_control.tenant_lifecycle(tenant_id uuid,property_id bigint,state text,business_type text);
 create table saas_control.subscriptions(tenant_id uuid,contract_id bigint,status text,period_ends_at timestamptz,grace_ends_at timestamptz);
 create table saas_control.contracts(id bigint,tenant_id uuid,snapshot jsonb);
 create table saas_control.runtime_config(enabled boolean);
 create function saas_control.commercial_window_allowed(text,timestamptz,timestamptz,timestamptz) returns boolean language sql as $$ select $1='active' $$;
 grant select on all tables in schema saas_control to saas_control_owner;
 insert into saas_control.runtime_config values(true);
 insert into saas_control.tenant_lifecycle values('${keys[0]}',1,'approved_for_test','restaurant');
 insert into saas_control.subscriptions values('${keys[0]}',1,'active');
 insert into saas_control.contracts values(1,'${keys[0]}','{"capabilities":{"pos":true}}');
 create table orders(${cols},id bigint,status text default 'new',kitchen_status text,order_source text default 'staff',
 table_number text,room_number text,note text,items jsonb default '[{"name":"Tea","qty":2}]',created_at timestamptz default now(),
 payment_verified_at timestamptz,creation_idempotency_key text,order_entry_type text);
 create table order_rounds(${cols},id bigint,order_id text,sequence_number int,source text,status text,items jsonb,note text,created_at timestamptz default now());
 create table hotels(tenant_id uuid,id bigint,slug text,is_active boolean);
 grant select on hotels to saas_control_owner;
 create table saas_control.demo_grants(tid uuid,pid bigint,slug text);
 grant select on saas_control.demo_grants to saas_control_owner;
 create function saas_control.private_demo_eligible(uuid,bigint,text) returns boolean language sql as
 $$select exists(select from saas_control.demo_grants where tid=$1 and pid=$2 and slug=$3)$$;
 create table tenants(id uuid,status text);
 grant select on tenants to saas_control_owner;
 insert into tenants values('${keys[0]}','active');
 create table hotel_staff_access(${cols},role text,is_active boolean,id bigint);
 create table hotel_feature_settings(${cols},enable_food_module boolean);
 create table food_order_bill_snapshots(${cols},id bigint,order_id text,snapshot_json jsonb,issued_at timestamptz default now());
 grant select on all tables in schema public to app_tenant_runtime;
 insert into hotels values('${keys[0]}',1,'test-inn',true);
 insert into hotel_staff_access values('${keys[0]}',1,'test-inn','owner',true,7);
 insert into orders(tenant_id,property_id,hotel_slug,id) values('${keys[0]}',1,'test-inn',10);
 `);
 await pool.query("begin;"+fs.readFileSync(__dirname+"/../supabase/migrations/20261231071000_thermal_station.sql","utf8")+"\ncommit;");
 await pool.query("begin;"+fs.readFileSync(__dirname+"/../supabase/migrations/20261231072500_thermal_staff_eligibility.sql","utf8")+"\ncommit;");
 async function tx(fn,k=keys) {
   const db=await pool.connect();
   try{await db.query("begin;set local role app_tenant_runtime;");
    await db.query("select set_config('app.tenant_id',$1,true),set_config('app.property_id',$2,true)",k.slice(0,2));
    const data=await fn(db);await db.query("commit");return data;
   }catch(e){await db.query("rollback");throw e;}finally{db.release();}
 }
 const setup=(action,extra={},version=3)=>tx(db=>manage(db,c,{version,action,...extra}));
 await assert.rejects(tx(db=>manage(db,{...c,owner:false},{action:"pair",version:0})),/Owner/);
 const {code}=await setup("pair",{},0);
 const pair=()=>tx(db=>device(db,keys,code,{pair:true}));
 const {token}=await pair();await assert.rejects(pair(),/expired/);
 const printers=[{name:"K",ready:true},{name:"C",ready:true}];
 const poll=report=>tx(db=>device(db,keys,token,{printers,report}));
 const ack=(job,state="spooled")=>poll({id:job.id,attempt:job.attempt,state});
 await poll();
 const settings={counter:"C",counterWidth:80,kitchen:"K",kitchenWidth:58,sources:["qr","staff","website"]};
 await setup("save",{settings},2);
 assert.equal((await poll()).job,undefined);
 const jobs=()=>tx(async db=>(await status(db,c)).jobs);
 assert.equal((await tx(db=>db.query("select * from thermal_stations"),[id(),"2"])).rowCount,0);
 await assert.rejects(tx(db=>device(db,keys,token,{printers}),[id(),"2"]),/expired/);
 await pool.query(`insert into orders(tenant_id,property_id,hotel_slug,id,order_source,status,creation_idempotency_key)
 values($1,$2,$3,11,'staff','new',null),($1,$2,$3,12,'website','payment_pending',null),
 ($1,$2,$3,13,'staff','new','offline:123'),($1,$2,$3,14,'website','payment_failed',null)`,keys);
 const concurrent=await Promise.all([poll(),poll(),poll()]);
 const claimed=concurrent.filter(x=>x.job);assert.equal(claimed.length,1);
 const first=claimed[0].job;assert.equal(first.width,58);assert.equal(first.printer,"K");assert.ok(first.lines.includes("KOT-11-01"));
 await ack(first);await ack(first);assert.equal((await poll()).job,undefined);
 const manual=()=>tx(db=>printKot(db,c,{order:"11",round:1,preview:false}));
 assert.equal((await manual()).duplicate,true);
 await pool.query(`update orders set items='[{"name":"Tea","qty":1}]' where id=11`);
 const updated=(await poll()).job;assert.ok(updated.lines.includes("CANCEL 1 x Tea"));await ack(updated);
 const addition=[{qty:1,name:"Cake",qrSubmissionReference:"added"}];
 // The secure QR RPC appends these items to the parent for billing without
 // an orderRoundSequence. No revised original should be dispatched.
 await pool.query(`update orders set items=items || $1::jsonb where id=11`,[JSON.stringify(addition)]);
 await pool.query(`insert into order_rounds values($1,$2,$3,1,'11',2,'qr','new',$4,'warm')`,[...keys,JSON.stringify(addition)]);
 const add=(await poll()).job;assert.ok(add.lines.includes("ADD-ON"));assert.ok(!add.lines.join("").includes("Tea"));await ack(add);
 assert.equal((await poll()).job,undefined);
 const preview=await tx(db=>printKot(db,c,{order:"11",round:1,preview:true}));
 assert.doesNotMatch(JSON.stringify(preview),/Cake/);
 const {createTenantMutationClient}=require("../utils/tenant-mutation-client");
 const client=createTenantMutationClient({tenantId:keys[0],propertyId:keys[1],propertySlug:keys[2]},
   {transactionRunner:(_scope,fn)=>fn(pool)});
 const change=()=>client.from("order_rounds").update({status:"preparing"}).eq("hotel_slug",keys[2])
   .eq("order_id","11").eq("sequence_number",2).select("*").maybeSingle();
 assert.equal((await change()).data.status,"preparing");
 await pool.query("update order_rounds set status='cancelled'");
 const cancelled=(await poll()).job;assert.equal(cancelled.lines[0],"CANCEL");await ack(cancelled);
 await pool.query("update orders set status='cancelled' where id=11");
 const root=(await poll()).job;assert.equal(root.lines[0],"CANCEL");assert.ok(!root.lines.join("").includes("Cake"));await ack(root);
 const stale=await change();assert.equal(stale.error,null);assert.equal(stale.data,null);
 await pool.query("update orders set status='new',payment_verified_at=now() where id=12");
 printers[0].ready=false;
 assert.equal((await poll()).job,undefined);
 assert.equal((await jobs())[0].state,"waiting");
 printers[0].ready=true;
 const web=(await poll()).job;assert.ok(web.lines.includes("Website"));await ack(web,"failed");
 const retry={id:web.id,attempts:1,checked:true};
 await setup("retry",retry);await assert.rejects(setup("retry",retry),/already/);
 const again=(await poll()).job;assert.notEqual(again.attempt,web.attempt);
 await pool.query("update thermal_jobs set updated_at=now()-interval '3 minutes' where state='sent'");
 assert.equal((await poll()).job,undefined);
 assert.equal((await jobs())[0].state,"uncertain");
 await ack(again);
 await pool.query(`insert into food_order_bill_snapshots values($1,$2,$3,2,'11','{"invoiceNumber":"DEMO","totals":{"grandTotal":123.55}}')`,keys);
 await tx(db=>counter(db,c,{order:"11"}));
 const bill=(await poll()).job;assert.equal(bill.printer,"C");assert.equal(bill.width,80);assert.ok(bill.lines.includes("TOTAL Rs. 123.55"));await ack(bill);
 await setup("test",{route:"kitchen"});await ack((await poll()).job);
 await pool.query("update hotels set is_active=false");await assert.rejects(poll(),/paused/);
 await pool.query("insert into saas_control.demo_grants values($1,$2,$3)",keys);
 assert.equal((await poll()).job,undefined);
 await pool.query("update saas_control.subscriptions set status='suspended'");await assert.rejects(poll(),/paused/);
 await setup("revoke");await assert.rejects(poll(),/expired/);
});
