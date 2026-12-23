"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),{randomUUID:id}=require("node:crypto");
const {Pool}=require("pg");
const {project,dates}=require("../utils/operations-books");
const {checkLines,distribute}=require("../utils/pos-guest-checks");
const {readInput}=require("../utils/property-journal");
const jobs=require("../utils/staff-jobs");
const period={from:"2026-01-01",to:"2026-12-31",timezone:"Asia/Kolkata"};

test("guest checks preserve every paisa across quantities, tax and discounted add-ons",()=>{
  for(let n=1;n<65;n++) {
    const lines=checkLines([{id:1,items:[{qty:3,price:5}],totals:{total:14+n/100,gst:0.03}},
      {id:2,items:[{qty:1,lineTotal:6}],totals:{total:6.04,gst:0.07}}],[{id:"1",amount:1400+n},{id:"2",amount:604}]);
    const guests=distribute(lines,[{name:"A",items:[2,0]},{name:"B",items:[1,1]}]);
    assert.equal(guests[0].total+guests[1].total,2004+n);
    assert.equal(guests[0].tax+guests[1].tax,10);
    assert.throws(()=>distribute(lines,[{items:[4,0]}]),/exceeds/);
    assert.throws(()=>distribute(lines,[{items:[2,1]}]),/every/);
  }
});
test("strict tenant input, dates and staff rights",()=>{
  assert.throws(()=>readInput({kind:"float",id:id(),amount:1,note:"opening",tenant_id:id()}));
  assert.throws(()=>readInput({kind:"credit",id:id(),amount:-1,customer:id(),ref:"B4"}));
  assert.throws(()=>dates({from:"2024-02-31"}));
  for(const method of ["GET","POST"]){
    assert.equal(jobs.taskFor(method,"/api/staff/operations/checks"),"collect");
    assert.equal(jobs.taskFor(method,"/api/staff/operations/floor"),"take");
    assert.equal(jobs.taskFor(method,"/api/staff/operations/books"),undefined);
  }
});
test("recipes are prospective, edits replace usage and cancelled lines release it",()=>{
  const base=[{id:"a",kind:"stock",details:{opening:4000,cost:12500},at:"2026-01-01"},
    {kind:"recipe",details:{code:"chai",lines:[{stock:"a",qty:100}]},at:"2026-01-02"},
    {kind:"recipe",details:{code:"chai",lines:[{stock:"a",qty:210}]},at:"2026-01-05"}];
  const order=(at,qty)=>({at,items:[{id:"chai",qty}],earned_at:at,totals:{gst:1,total:21}});
  const q=(...orders)=>project(base,orders,period).view;
  assert.equal(q(order("2026-01-01",1)).stock[0].onHand,4000);
  assert.equal(q(order("2026-01-04",2),order("2026-01-06",1)).stock[0].onHand,3590);
  assert.equal(q(order("2026-01-04",3)).pnl.net,-1750);
  assert.equal(q().stock[0].onHand,4000);
});

test("PostgreSQL operations API on a disposable loopback cluster",{skip:!process.env.CASHIER_PG_PASSWORD},async t=>{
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
  const scope="tenant_id uuid,property_id bigint,hotel_slug text";
  await db.query(`create table orders(${scope},id bigint primary key,parent_order_id text,order_version bigint default 1,
    status text default 'new',payment_status text default 'unpaid',payment_method text default 'COD',payment_gateway text,
    payment_metadata jsonb,paid_at timestamptz,created_at timestamptz default clock_timestamp(),payment_amount numeric,
    payment_verified_at timestamptz,bill_number text,billed_at timestamptz,gateway_order_id text,gateway_payment_id text,
    financial_snapshot_version integer,billing_status text default 'not_billed',items jsonb,room_service_charge_to_room boolean default false,
    totals jsonb default '{"total":105,"gst":5}',table_number text,restaurant_table_id bigint,order_source text default 'staff',
    kitchen_status text default 'new',order_type text default 'dine-in',order_group_id text,order_sequence_label text,addon_sequence int,order_entry_type text);
    create table restaurant_tables(${scope},id bigint,table_code text,row_version bigint default 1,is_active boolean default true,operational_status text default 'active');
    create function is_dine_in_order_open(text,text,text,text) returns boolean language sql as 'select $1 <> ''cancelled''';
    create table qr_order_submissions(${scope},order_id text);
    create table food_order_bill_snapshots(${scope},order_id text);
    create table menu_items(${scope},item_id text,name text,price numeric,is_archived boolean);
    create table food_payment_refunds(${scope},status text,mode text,amount_minor bigint,reviewed_at timestamptz,created_at timestamptz);
    create table room_bookings(${scope},id bigint,checked_out_at timestamptz,total_amount numeric,tax_amount numeric,booking_status text);
    create table room_booking_refunds(${scope},booking_id bigint,created_at timestamptz,amount numeric,status text);
    create table room_booking_payments(${scope},booking_id bigint,amount numeric,payment_status text);
    create table pos_shifts(${scope},cashier_id bigint,closed_at timestamptz,id uuid);
    grant select,update on all tables in schema public to app_tenant_runtime;`);
  await db.query(fs.readFileSync(path.join(__dirname,"../supabase/migrations/20261223060204_property_operations.sql"),"utf8"));
  await db.query(fs.readFileSync(path.join(__dirname,"../supabase/migrations/20261223060537_property_operations_scope.sql"),"utf8"));
  await db.query(fs.readFileSync(path.join(__dirname,"../supabase/migrations/20261223064401_stay_folios.sql"),"utf8"));
  const keys=[id(),"81","fixture"],other=[id(),"82","other"];
  async function tx(k,fn){
    const client=await db.connect();
    try{
      await client.query("begin; set local role app_tenant_runtime");
      await client.query("select set_config('app.tenant_id',$1,true),set_config('app.property_id',$2,true)",k.slice(0,2));
      const result=await fn(client);await client.query("commit");return result;
    }catch(e){await client.query("rollback");throw e;}finally{client.release();}
  }
  const {buildOperationsRouter}=require("../routes/staff-operations");
  const {attachTenantRequestContext}=require("../utils/tenant-request-context");
  const {normalizeHotelFeatureConfig}=require("../utils/hotel-feature-settings");
  const express=require("express"),app=express();app.use(express.json());
  let current=keys,role="owner",rights=[],pos=true,pms=true;
  const auth=(req,res,next)=>{
    const [tenantId,propertyId,propertySlug]=current;
    attachTenantRequestContext(req,{tenantId,propertyId,propertySlug,source:"staff_jwt_hotel"});
    req.staffUser={displayName:"QA",access:{rights}};
    req.authPrincipal={tenant_id:tenantId,property_id:propertyId,principal_type:"hotel_staff",
      hotel_slug:propertySlug,principal_id:"7",role};
    req.staffHotelSlug=propertySlug;req.staffRole=role;req.authSession={session_id:id()};
    req.staffPlan={allowed:true,managed:true,commercialActive:false,capabilities:{pms,pos,reporting:true}};next();
  };
  const features=async()=>normalizeHotelFeatureConfig({enableFoodModule:true,enableFoodReports:true,enableRoomModule:true,enableRoomReports:true});
  app.use("/api/staff/operations",buildOperationsRouter({auth,features,transaction:(ctx,fn)=>tx(current,fn)}));
  app.use("/api/staff/cashier",require("../routes/staff-cashier").buildCashierRouter({auth,features,transaction:(ctx,fn)=>tx(current,fn)}));
  const server=await new Promise(resolve=>{const s=app.listen(0,"127.0.0.1",()=>resolve(s));});
  t.after(()=>server.close());
  const base="http://127.0.0.1:"+server.address().port;
  async function call(route,input,status=200){
    const r=await fetch(base+"/api/staff/operations/"+route,input?{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(input)}:{});
    const result=await r.json();assert.equal(r.status,status,route+" "+(result.message||""));return result;
  }
  const entry=(kind,d)=>({id:id(),kind,...d});
  const send=async(kind,d,status)=>{const input=entry(kind,d);await call("books",input,status);return input.id;};
  await db.query("insert into menu_items values ($1,$2,$3,'rice','Rice',50,false)",keys);
  const s=await send("stock",{name:"Rice",opening:3000,unit:"kg",cost:5000,low:1000});
  await send("recipe",{code:"rice",lines:[{stock:s,qty:100}]});
  const supplier=await send("supplier",{name:"Supplier"});
  const purchase=await send("purchase",{supplier,stock:s,qty:1000,amount:7000,ref:"A"});
  await send("return",{purchase,qty:500});
  await send("return",{purchase,qty:501},409);
  await send("supplierPayment",{supplier,amount:2000,method:"cash",ref:"C"});
  await send("waste",{stock:s,qty:200,note:"Spill"});
  await send("count",{stock:s,actual:3200,note:"Count"});
  const c=await send("customer",{name:"Account",limit:5000});
  await send("credit",{customer:c,amount:4500,ref:"F1"});
  await send("credit",{customer:c,amount:600,ref:"F2"},409);
  await send("credit",{customer:c,amount:1,ref:"F1"},409);
  await send("recovery",{customer:c,amount:500,ref:"P1",method:"cash"});
  await send("float",{amount:1000,note:"Deposit"});
  const expense=entry("expense",{amount:300,note:"Travel",category:"Taxi",method:"petty"});
  const repeat=await Promise.all([call("books",expense),call("books",expense)]);
  assert.equal(repeat.filter(r=>r.replay).length,1);
  await call("books",{...expense,amount:500},409);
  await send("expense",{amount:900,note:"Travel",category:"Taxi",method:"petty"},409);
  const first=await call("books");
  assert.equal(first.petty,700);assert.equal(first.accounts[0].balance,1500);assert.equal(first.accounts[1].balance,4000);
  assert.equal(first.stock[0].cost,5500);assert.equal(first.pnl.waste,1100);assert.equal(first.pnl.variance,550-750);
  await send("void",{entry:expense.id,note:"Correction"});assert.equal((await call("books")).petty,1000);
  await send("void",{entry:expense.id,note:"Again"},409);
  await tx(other,async client=>assert.equal((await client.query("select * from property_operations")).rowCount,0));
  await assert.rejects(tx(other,client=>client.query("insert into property_operations(tenant_id,property_id,hotel_slug,id,actor_id,actor_name,kind,subject,request_hash,details) values($1,$2,$3,gen_random_uuid(),1,'QA','stock','x','digest','{}')",keys)),/row-level security/);
  current=other;assert.equal((await call("books")).accounts.length,0);
  await send("recovery",{customer:c,amount:100,ref:"Z",method:"cash"},409);current=keys;
  await db.query("insert into room_bookings values($1,$2,$3,1,now(),112,12,'checked_out')",keys);
  await db.query("insert into room_booking_payments values($1,$2,$3,1,120,'paid')",keys);
  await db.query("insert into room_booking_refunds values($1,$2,$3,1,now(),10,'completed')",keys);
  for(const i of [1,2,3,4,5]) {
    await db.query("insert into restaurant_tables(tenant_id,property_id,hotel_slug,id,table_code) values($1,$2,$3,$4,$5)",[...keys,i,"T"+i]);
    if(i!==3)await db.query(`insert into orders(tenant_id,property_id,hotel_slug,id,table_number,restaurant_table_id,items)
      values($1,$2,$3,$4,$5,$4,'[{"id":"rice","name":"Rice","qty":2,"price":50}]')`,[...keys,i,"T"+i]);
  }
  await db.query("insert into qr_order_submissions values($1,$2,$3,'4')",keys);
  await db.query("update orders set payment_status='paid',paid_at=now() where id=5");
  const report=await call("books");
  assert.equal(report.stock[0].onHand,2400);assert.equal(report.pnl.food,10000);
  assert.equal(report.pnl.rooms,10000);assert.equal(report.pnl.cost,1100);
  assert.equal(report.pnl.refunds,200);
  await db.query("update orders set status='cancelled' where id=4");
  assert.equal((await call("books")).stock[0].onHand,2600);
  await db.query("update orders set status='new' where id=4");
  async function request(a,b) {
    const {tables}=await call("floor"),x=tables[a-1],y=tables[b-1];
    return entry("move",{from:x.code,to:y.code,source:x.order,target:y.order,stamp:x.version.slice(0,32)+y.version.slice(0,32)});
  }
  await call("floor",await request(4,3),409);await call("floor",await request(5,3),409);
  const move=await request(1,3);await call("floor",move);
  await call("floor",{...move,id:id()},409);
  await call("floor",await request(3,2));
  const q=await call("checks?order=2&family=1");
  assert.equal(q.total,21000);
  const body=entry("split",{order:"2",family:true,stamp:q.stamp,guests:[{name:"A",items:[1,0]},{name:"B",items:[1,2]}]});
  const split=await call("checks",body);assert.equal(split.saved.checks[0].total,5250);
  assert.equal((await db.query("select count(*) from orders where payment_status='paid'")).rows[0].count,"1");
  await db.query("update orders set order_version=order_version+1 where id=2");
  await call("checks",{...body,id:id()},409);
  role="staff";await call("books",null,403);await call("floor",null,403);await call("checks",null,403);
  rights=["take"];await call("floor");await call("checks",null,403);
  rights=["collect"];await call("checks");await call("books",null,403);
  role="owner";pos=false;await call("floor",null,403);await call("checks",null,403);
  const roomOnly=await call("books");
  assert.equal(roomOnly.food,false);assert.equal(roomOnly.stock.length,0);
  assert.equal(roomOnly.accounts.some(p=>p.kind==="supplier"),false);
  await send("edit",{entry:s,low:0,name:"Test"},409);pos=true;pms=false;
  assert.equal((await call("books")).rooms,false);pms=true;
  if(process.env.OPS_BROWSER==="1")await require("./property-operations-browser.cjs")(app,base);
});
