"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),{randomUUID:id}=require("node:crypto");
const {Pool}=require("pg");
const {model,route,validateEvent}=require("../utils/stay-folios");
const read=name=>fs.readFileSync(path.join(__dirname,name),"utf8");
const future=n=>new Date(Date.now()+n*86400000).toISOString();
const event=(kind,details)=>({kind,details,id:id(),at:new Date()});
const group={name:"Orchid",phone:"9876543210",company:null,from:future(4).slice(0,10),to:future(6).slice(0,10),
  rooms:["1","2"].map(room=>({room,guest:"Guest "+room,adults:2,children:0}))};
test("split folios conserve GST, receipts and indivisible paise",()=>{
  const stays=[{id:"1",guest:"Guest A",room:"201",total:100.01,tax:5.01,balance:80,status:"checked_in"}];
  const m=model(stays,[]),line=m.lines[0];
  const req={line:line.id,stamp:line.stamp,shares:[{payer:"guest",amount:6000},{payer:"person:B",amount:4001}]};
  const x=model(stays,[event("route",route(m,req))]);
  assert.equal(x.lines[0].due,8000);
  assert.equal(x.flat[0].tax+x.flat[1].tax,501);
  assert.throws(()=>route(m,{...req,stamp:"old"}),/changed/);
  assert.throws(()=>route(m,{...req,shares:req.shares.slice(0,1)}),/add up/);
  assert.throws(()=>route(m,{...req,shares:[{payer:"master",amount:10001}]}));
});
test("banquet holds validate time, capacity and touching slots",()=>{
  const v=event("venue",{name:"Hall",capacity:100});
  const d={venue:v.id,start:future(5),end:future(6),people:90,fixed:0,rate:10000,tax:0};
  const m=model([],[v,event("event",d)]);
  assert.throws(()=>validateEvent(d,m),/busy/);
  assert.throws(()=>validateEvent({...d,people:120},m),/capacity/);
  validateEvent({...d,start:d.end,end:future(7)},m);
});
test("PG17 group booking, folios, corporate, minibar, laundry, banquet, permissions and RLS",{skip:!process.env.CASHIER_PG_PASSWORD},async t=>{
  process.env.NODE_ENV="test";process.env.SUPABASE_URL="https://example.invalid";
  process.env.SUPABASE_SERVICE_ROLE_KEY=id();process.env.JWT_SECRET=id();
  const config={host:"127.0.0.1",port:57419,user:"postgres",database:"postgres",ssl:false,password:process.env.CASHIER_PG_PASSWORD};
  const admin=new Pool(config),database="fixture_"+id().replaceAll("-","");
  await admin.query("create database "+database);
  const db=new Pool({...config,database});
  t.after(async()=>{await db.end();await admin.query("drop database "+database);await admin.end();});
  for(const role of ["anon","authenticated","service_role","app_tenant_runtime"]){
    if(!(await admin.query("select from pg_roles where rolname=$1",[role])).rowCount)await admin.query("create role "+role);
  }
  await db.query(read("stay-fixture.sql"));
  await db.query(read("../supabase/migrations/20261223060204_property_operations.sql"));
  await db.query(read("../scripts/task6-b-booking-atomic-runtime-fix.sql").match(/create or replace function public\.task6_create_room_booking_atomic\([\s\S]*?\$task6_create_room_booking_atomic\$;/i)[0]);
  await db.query(read("../scripts/upgrade-manual-room-booking-advance-payment.sql").match(/create or replace function public\.record_room_booking_payment\([\s\S]*?\$\$;/i)[0]);
  await db.query(read("../supabase/migrations/20261223064401_stay_folios.sql"));
  await db.query(read("../supabase/migrations/20261223073130_folio_documents.sql"));
  const keys=[id(),"71","orchid"],other=[id(),"82","lotus"];
  await db.query("insert into hotels values ($2,$1,$3)",keys);
  await db.query("insert into rooms(tenant_id,property_id,hotel_slug,id,room_number) select $1,$2,$3,i,i::text from generate_series(1,8) i",keys);
  await db.query("insert into hotel_room_tax_settings values ($1,$2,$3,true,false)",keys);
  await db.query("insert into room_rate_plans values ($1,$2,$3,1,1,1,null,null,true,1300,2)",keys);
  await db.query("insert into hotel_room_advance_policies values ($1,$2,$3,'optional',true,array['cash','card'],true)",keys);
  const {buildFolioRouter}=require("../routes/staff-folios");
  const {attachTenantRequestContext}=require("../utils/tenant-request-context");
  const {normalizeHotelFeatureConfig}=require("../utils/hotel-feature-settings");
  const express=require("express"),app=express();app.use(express.json());
  let current=keys,role="owner",rights=[],pms=true;
  const auth=(req,res,next)=>{
    const [tenantId,propertyId,propertySlug]=current;
    attachTenantRequestContext(req,{tenantId,propertyId,propertySlug,source:"staff_jwt_hotel"});
    req.staffUser={displayName:"QA",access:{rights}};
    req.authPrincipal={tenant_id:tenantId,property_id:propertyId,principal_type:"hotel_staff",
      hotel_slug:propertySlug,principal_id:"7",role};
    req.staffHotelSlug=propertySlug;req.staffRole=role;req.authSession={session_id:id()};
    req.staffPlan={allowed:true,managed:true,commercialActive:false,capabilities:{pms,pos:true,reporting:true}};next();
  };
  async function transaction(ctx,fn){
    const client=await db.connect();
    try{
      await client.query("begin;set local role app_tenant_runtime");
      await client.query("select set_config('app.tenant_id',$1,true),set_config('app.property_id',$2,true)",current.slice(0,2));
      const value=await fn(client);await client.query("commit");return value;
    }catch(e){await client.query("rollback");if(!e.cashierStatus)console.log("Fixture",e.message);throw e;}
    finally{client.release();}
  }
  const features=async()=>normalizeHotelFeatureConfig({enableRoomModule:true,enableRoomReports:true,enableRoomBooking:true,enableFoodModule:true,enableRoomService:true});
  app.use("/api/staff/folios",buildFolioRouter({auth,features,transaction,checkoutEnabled:()=>true}));
  const server=await new Promise(resolve=>{const s=app.listen(0,"127.0.0.1",()=>resolve(s));});
  t.after(()=>server.close());
  const base="http://127.0.0.1:"+server.address().port;
  async function call(input,status=200,extra=""){
    const r=await fetch(base+"/api/staff/folios"+extra,input?{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(input)}:{});
    const result=await r.json();assert.equal(r.status,status,extra+" "+(result.message||""));return result;
  }
  const post=(kind,d,status)=>call({id:id(),kind,...d},status);
  const quote=(d=group,status)=>call(d,status,"/quote");
  await db.query("insert into room_maintenance values($1,$2,$3,8,'open',now(),null)",keys);
  assert.equal((await call(null,200,"?from="+group.from+"&to="+group.to)).rooms.length,7);
  await quote({...group,rooms:[group.rooms[0],group.rooms[0]]},409);
  const q=await quote();
  assert.equal(q.total,460000);
  await db.query("update rooms set base_price=1100 where id=1");
  await post("group",{...group,stamp:q.stamp},409);
  await db.query("update rooms set base_price=1000 where id=1");
  const corp={name:"Company A",contact:"Accounts",gstin:"",address:"Address",place:"07",terms:21,limit:50000};
  const company=(await post("company",corp)).id;
  const limited={...group,company};
  await post("group",{...limited,stamp:(await quote(limited)).stamp},409);
  assert.equal((await call()).stays.length,0);
  const request={kind:"group",id:id(),...group,stamp:q.stamp};
  const result=await Promise.all([call(request),call(request)]);
  assert.equal(result.filter(r=>r.replay).length,1);
  await quote(group,409);
  const m=await call();
  assert.equal(m.stays.length,2);
  const b=m.stays[0].id;
  await db.query(`insert into orders values($1,$2,$3,$4,'[]','{"total":100}','new','unpaid',true)`,[...keys,b]);
  assert.equal((await call()).stays[0].food.due,10000);
  assert.equal(m.groups[0].bookings.length,2);
  await post("link",{name:"Duplicate",bookings:m.groups[0].bookings},409);
  const laundry={booking:b,type:"Laundry",name:"Shirt",qty:2,rate:5000,tax:500};
  await post("service",laundry,409);
  await db.query("update room_bookings set booking_status='checked_in' where id=$1",[b]);
  const shirt=(await post("service",laundry)).id;
  assert.equal((await call(null,200,"/attention/"+b)).pending,1);
  await post("delivery",{service:shirt});await post("delivery",{service:shirt},409);
  const minibar=(await post("service",{...laundry,type:"Minibar",name:"Juice"})).id;
  await post("cancel",{service:minibar,reason:"Wrong room"});
  const l=m.lines[0],shares=[{payer:company,amount:40000},{payer:"master",amount:160000}];
  const fresh=(await call()).lines[0];
  const routing={line:l.id,stamp:fresh.stamp,shares};
  await post("route",routing);
  await post("route",routing,409);
  const currentBill=await call(),key=l.id+".0";
  await post("statement",{company,keys:[key],stamp:currentBill.version});
  const snap=await call();
  assert.equal(snap.statements[0].total,40000);
  await post("statement",{company,keys:[key],stamp:snap.version},409);
  const payment={reference:"TEST-ONE",method:"cash",lines:[{key,amount:30000},{key:shirt+".0",amount:5000}],stamp:snap.version};
  await post("receipt",{...payment,method:"upi"},409);
  await post("receipt",payment);const after=await call();
  assert.equal(after.companies[0].due,10000);
  assert.equal(after.statements[0].total,40000);
  assert.equal(after.lines.find(x=>x.id===shirt).due,5000);
  assert.equal((await call(null,200,"/attention/"+b)).amount,5000);
  assert.equal(Number(after.stays[0].balance),1700);
  await post("receipt",payment,409);await post("cancel",{service:shirt,reason:"Test"},409);
  const second=after.lines.find(x=>x.kind==="Room"&&x.booking!==b);
  const multi={kind:"receipt",id:id(),reference:"TEST-GROUP",method:"cash",stamp:after.version,
    lines:[{key:l.id+".1",amount:10000},{key:second.id+".0",amount:12001},{key:shirt+".0",amount:5000}]};
  await call(multi);
  assert.equal((await call(multi)).replay,true);
  const applied=await call();
  assert.equal(applied.receipts.at(-1).total,27001);
  assert.equal(Number(applied.stays[0].balance),1600);
  assert.equal(Number(applied.stays[1].balance),Number(after.stays[1].balance)-120.01);
  assert.equal((await call(null,200,"/attention/"+b)).amount,0);
  const payments=(await db.query("select * from room_booking_payments where notes=$1",["Folio receipt · TEST-GROUP"])).rows;
  assert.equal(payments.length,2);
  assert.equal(new Set(payments.map(x=>x.receipt_reference)).size,2);
  assert.deepEqual(payments.map(x=>x.provider_reference).filter(Boolean),["TEST-GROUP"]);
  await post("receipt",{reference:"TEST-GROUP",method:"cash",stamp:applied.version,lines:multi.lines.slice(0,2)},409);
  assert.equal((await call()).version,applied.version);
  const venue=(await post("venue",{name:"Main hall",capacity:300})).id;
  const hall={venue,customer:"Guest",name:"Wedding",contact:"Phone",start:future(10),end:future(11),people:100,
    rate:50000,fixed:100000,tax:20000,package:"Dinner",group:request.id};
  const ev=(await post("event",hall)).id;
  await post("event",hall,409);
  await post("stage",{event:ev,stage:"confirmed"});
  const active=await call();assert.equal(active.lines.find(l=>l.id===ev).amount,5100000);
  await post("receipt",{reference:"TEST-EVENT",method:"card",stamp:active.version,lines:[{key:ev+".0",amount:10000}]});
  await post("stage",{event:ev,stage:"cancelled",note:"Test"},409);
  await post("stage",{event:ev,stage:"completed"},409);
  await db.query("update stay_folio_events set details=details||jsonb_build_object('start',now()-interval '2 hours','end',now()-interval '1 hour') where id=$1",[ev]);
  await post("stage",{event:ev,stage:"completed"});
  await db.query("alter table room_booking_payments add column tenant_id uuid,add column property_id bigint; alter table room_booking_refunds add column tenant_id uuid,add column property_id bigint");
  await transaction({},async client=>{
    const report=await require("../utils/operations-books").books(client,{keys,rooms:true,food:false},{});
    assert.equal(report.view.pnl.services,5089500);
    const plan=await client.query("explain select id from stay_folio_events");
    assert.match(JSON.stringify(plan.rows),/InitPlan/);
  });
  await db.query(read("folio-credit-fixture.sql"));
  const water=(await post("service",{...laundry,type:"Minibar",name:"Test",qty:1,rate:1050,tax:50})).id;
  const invoice={line:water,stamp:(await call()).lines.find(l=>l.id===water).stamp,company:null,
    name:"Guest",address:"Demo",gstin:"",place:"27",code:"2201",rate:500};
  await post("invoice",{...invoice,rate:1200},409);
  const doc=(await post("invoice",invoice)).id;
  await post("invoice",invoice,409);
  const billed=await call(),inv=billed.documents[0];
  assert.equal(inv.cgst+inv.sgst,50);assert.equal(inv.igst,0);
  const reference="TEST-SERVICE";
  const small=await post("receipt",{reference,method:"cash",stamp:billed.version,lines:[{key:water+".0",amount:1050}]});
  const settled=await call();
  const makeCredit=async()=>({invoice:doc,reason:"QA correction",stamp:(await call()).lines.find(l=>l.id===water).stamp});
  await post("credit",await makeCredit(),409);
  const rev={receipt:small.id,key:water+".0",stamp:settled.version,reason:"Incorrect entry"};
  await post("reversal",rev);
  await post("reversal",{...rev,stamp:(await call()).version},409);
  await post("credit",await makeCredit());
  const credited=await call();
  assert(!credited.lines.some(l=>l.id===water));assert.equal(credited.documents[1].original,inv.number);
  assert.equal((await call(null,200,"/attention/"+b)).amount,0);
  await transaction({},async client=>{
    const report=await require("../utils/operations-books").books(client,{keys,rooms:true,food:false},{});
    assert.equal(report.view.pnl.services,5089500);
    const r=await require("../utils/property-day-close").reportCollections(client,{keys},{range:"today"},"rooms");
    assert.equal(r.services.received,200);assert.equal(r.services.net,50895);
    assert.equal(r.daily.reduce((s,d)=>s+(d.corrections||0),0),10.5);
    assert.equal(r.daily.reduce((s,d)=>s+d.refunds,0),0);
  });
  const big=(await post("company",{...corp,name:"Company Credit",limit:500000})).id;
  // Restore the fixture's tax-free room catalogue after the service GST test.
  await db.query("update hotel_room_tax_settings set gst_enabled=false,gst_registered=false");
  // Use a fresh stay without a past receipt for the transfer.
  const demo={...group,rooms:["5","6"].map(room=>({room,guest:"Credit guest",adults:1,children:0})),company:big};
  await post("group",{...demo,stamp:(await quote(demo)).stamp});
  const booked=(await call()).groups.at(-1).bookings[0];
  await db.query("update room_bookings set booking_status='checked_in' where id=$1",[booked]);
  const open=await call(),debt=open.lines.find(l=>l.booking===booked);
  assert.equal(open.companies.at(-1).ageing.unbilled,2*debt.due);
  await post("statement",{company:big,keys:[debt.parts[0].key],stamp:open.version});
  const authorized=await call();
  const checkout={kind:"checkout",id:id(),booking:booked,onAccount:true,method:"cash",amount:0,deferred:debt.due,reference:"",stamp:authorized.version};
  await call({...checkout,amount:10},409);
  await call(checkout);assert((await call(checkout)).replay);
  const transferred=await call();
  assert.equal(transferred.stays.find(s=>s.id===booked).status,"checked_out");
  assert.equal(transferred.companies.at(-1).ageing.current,debt.due);
  assert.equal((await db.query("select count(*)::int n from room_booking_payments where booking_id=$1",[booked])).rows[0].n,0);
  const cash=async n=>post("receipt",{method:"cash",reference:"AR-"+n,lines:[{key:debt.parts[0].key,amount:n}],stamp:(await call()).version});
  await cash(100);await cash(debt.due-100);
  assert.equal((await call()).companies.at(-1).due,debt.due); // Second room remains unbilled.
  const frozen=(await db.query("select snapshot_json from room_checkout_bill_snapshots where booking_id=$1",[booked])).rows[0].snapshot_json;
  assert.equal(frozen.totals.paid,0);assert.equal(frozen.totals.balance,debt.due/100);
  current=other;
  assert.equal((await call()).groups.length,0);
  await transaction({},async client=>assert.equal((await client.query("select * from stay_folio_events")).rowCount,0));
  await post("service",laundry,404);
  current=keys;role="staff";await call(null,403);rights=["rooms","roomPay","stays"];assert.equal((await call()).companies.length,0);
  await post("company",corp,403);await post("receipt",payment,403);
  role="owner";pms=false;await call(null,403);pms=true;
  if(process.env.STAY_BROWSER==="1")await require("./stay-browser.cjs")(app,base,group);
});
