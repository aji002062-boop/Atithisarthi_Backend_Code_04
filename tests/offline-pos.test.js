"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),{randomUUID:id}=require("node:crypto");
const {Pool}=require("pg");
const read=filename=>fs.readFileSync(path.join(__dirname,filename),"utf8");
test("Offline POS uses atomic creation, kitchen guards, cashier and bill finalizer together",{skip:!process.env.CASHIER_PG_PASSWORD},async t=>{
  process.env.NODE_ENV="test";process.env.SUPABASE_URL="https://example.invalid";
  process.env.SUPABASE_SERVICE_ROLE_KEY=id();process.env.JWT_SECRET=id();
  const config={host:"127.0.0.1",port:57419,user:"postgres",database:"postgres",ssl:false,password:process.env.CASHIER_PG_PASSWORD};
  const admin=new Pool(config),database="fixture_"+id().replaceAll("-","");
  await admin.query("create database "+database);
  const db=new Pool({...config,database});
  t.after(async()=>{await db.end();await admin.query("drop database "+database);await admin.end();});
  const {account,postTicket,catalogue}=require("../routes/staff-offline");
  const tid=id(),ctx={keys:[tid,"1","test-inn"],actor:"7",owner:true,rights:[],name:"QA",
    scope:{tenantId:tid,propertyId:"1",propertySlug:"test-inn"}};
  const cols="tenant_id uuid,property_id bigint,hotel_slug text";
  await db.query(`
    create table orders(id bigserial primary key, hotel_name text, customer_name text, customer_phone text, customer_address text,
      payment_method text, note text, items jsonb, totals jsonb, whatsapp_message text, status text,
      created_at timestamptz default now(), hotel_slug text, order_type text, table_number text, order_source text,
      payment_status text, billing_status text, bill_number text, billed_at timestamptz, paid_at timestamptz,
      payment_gateway text, gateway_order_id text, gateway_payment_id text, gateway_signature text, gateway_status text,
      payment_verified_at timestamptz, payment_amount numeric(12,2), payment_currency text, payment_error text,
      payment_metadata jsonb, gateway_transfer_id text, gateway_transfer_status text, gateway_settlement_status text,
      gateway_transfer_error text, tracking_token text, tracking_token_created_at timestamptz, parent_order_id text,
      order_group_id text, order_entry_type text, order_sequence_label text, addon_sequence integer,
      created_by_staff_id bigint, kitchen_status text, room_id bigint, room_booking_id bigint, room_number text,
      room_service_guest_name text, room_service_charge_to_room boolean, restaurant_table_id bigint,
      order_version bigint default 1, last_item_added_at timestamptz, tenant_id uuid, property_id bigint,
      creation_idempotency_scope text, creation_idempotency_key text, creation_request_fingerprint text,
      billing_idempotency_key text, billing_request_fingerprint text, financial_snapshot_version integer,
      billing_idempotency_scope text);
    create table food_order_bill_audit(id bigserial primary key, hotel_slug text, actor_id text, actor_role text, action text, order_id text,
      invoice_number text, snapshot_id bigint, format_version integer, details_json jsonb,
      created_at timestamptz default now(), tenant_id uuid, property_id bigint);
    create table food_order_bill_snapshots(id bigserial primary key, hotel_slug text, order_id text, invoice_number text, snapshot_version integer,
      template_version integer, snapshot_json jsonb, payload_hash text, reprint_count integer, issued_by text,
      issued_by_role text, issued_at timestamptz, created_at timestamptz default now(), updated_at timestamptz,
      tenant_id uuid, property_id bigint);
    create table pos_collections(tenant_id uuid, property_id bigint, hotel_slug text, order_id bigint, cashier_id bigint, shift_id uuid,
      receipt_id uuid, request_hash text, paid_at timestamptz, amount_minor bigint, parts jsonb);
    create table pos_shifts(id uuid, tenant_id uuid, property_id bigint, hotel_slug text, cashier_id bigint, cashier_name text,
      opening_minor bigint, opened_at timestamptz, closed_at timestamptz, closed_by bigint,
      close_summary jsonb);
    create table hotels(id bigint,tenant_id uuid,slug text);
    create table hotel_profiles(${cols},hotel_name text,gst_percent numeric);
    create table hotel_ordering_settings(${cols},staff_ordering_enabled boolean,enforce_table_master boolean);
    create table hotel_staff_access(${cols},id bigint,display_name text,role text);
    create table food_order_bill_formats(${cols},is_active boolean);
    create table room_checkout_bill_formats(${cols},is_active boolean);
    create table room_bookings(${cols},id bigint);
    create table rooms(${cols},id bigint);
    create table restaurant_tables(${cols},id bigint,table_code text,is_active boolean,operational_status text);
    create table menu_categories(${cols},category_key text,is_active boolean,staff_enabled boolean);
    create table menu_items(${cols},item_id text,name text,price numeric,item_type text,category text,is_available boolean,is_archived boolean);
    create table menu_combo_items(${cols},id bigint,combo_item_id text,child_item_id text,quantity int,sort_order int);
    create table menu_combo_settings(${cols},combo_item_id text,start_time time);
  `);
  async function install(file,names) {
    const sql=read("../"+file+".sql");
    for (const name of names.split(" ")) {
      const body=sql.slice(sql.toLowerCase().indexOf("create or replace function public."+name+"("));
      const delim=body.match(/as\s+(\$\w*\$)/i)[1];
      const end=body.indexOf(delim+";",body.indexOf(delim)+delim.length);
      assert.ok(end>0,name);
      await db.query(body.slice(0,end+delim.length+1));
    }
  }
  await install("scripts/task6-a-transaction-support-expand","task6_safe_numeric");
  await install("supabase/migrations/20261217060725_food_gst_paise","task6_order_snapshot_valid");
  await install("scripts/task6-a-transaction-support-expand","task6_order_payable_total");
  await install("scripts/upgrade-secure-qr-order-lifecycle","is_dine_in_order_open get_staff_active_table_order sync_dine_in_order_terminal_lifecycle");
  await install("scripts/task6-c-order-atomic-idempotency","task6_create_order_atomic");
  await install("scripts/task6-e-a-pos-billing-finalizer","task6_finalize_order_family");
  await db.query(`create table staff_approvals(${cols},id uuid,order_id bigint,kind text,decision text,details jsonb);
    do $$begin if not exists(select from pg_roles where rolname='app_tenant_rpc_owner') then
      create role app_tenant_rpc_owner; end if;end$$;
    alter function task6_finalize_order_family(text,bigint,text,text,text,timestamptz,text,text,jsonb)
      owner to app_tenant_rpc_owner;`);
  await db.query(read("../supabase/migrations/20270101072300_workday_pos_billing.sql"));
  assert.equal((await db.query("select has_schema_privilege('app_tenant_rpc_owner','public','create') access")).rows[0].access,false);
  await install("scripts/task6-e-b-order-state-finality-guard","task6_guard_order_state_and_finality");
  await install("scripts/task6-e-b2-finalized-order-operational-guard","task6_guard_finalized_order_operational_state");
  await db.query(`create trigger orders_00 before update on orders for each row execute function sync_dine_in_order_terminal_lifecycle();
    create trigger orders_10 before update on orders for each row execute function task6_guard_order_state_and_finality();
    create trigger orders_11 before update on orders for each row execute function task6_guard_finalized_order_operational_state();`);
  await db.query("insert into hotels values(1,$1,$2)",[tid,ctx.keys[2]]);
  for(const [table,values] of Object.entries({hotel_profiles:"'Test Inn',5",hotel_ordering_settings:"true,false",
    hotel_staff_access:"7,'QA','owner'",menu_categories:"'snacks',true,true",restaurant_tables:"11,'A1',true,'active'",
    menu_items:"'tea','Tea',10.50,'single','snacks',true,false"}))
    await db.query("insert into "+table+" values($1,$2,$3,"+values+")",ctx.keys);
  await db.query("insert into menu_items values($1,$2,$3,'pair','Tea for two',19,'combo','snacks',true,false)",ctx.keys);
  await db.query("insert into menu_combo_items values($1,$2,$3,1,'pair','tea',2,1)",ctx.keys);
  const initial=await catalogue(db,ctx);
  assert.equal(initial.items.find(m=>m.id==="pair").parts,"2 × Tea");
  await db.query("insert into menu_combo_settings values($1,$2,$3,'pair','06:00')",ctx.keys);
  const menu=await catalogue(db,ctx);
  assert.equal(menu.items.length,1);
  const ticket={request:id(),account:account(ctx),shift:null,capturedAt:new Date().toISOString(),table:"A1",tableId:"11",
    lines:[{id:"tea",name:"Tea",price:1050,qty:1,note:"Hot"}],note:"QA",gst:50000,total:1103,stage:"served",bill:true,cash:true};
  async function post(patch={},actor=ctx,extra={}) {
    const client=await db.connect();
    try {
      await client.query("begin");
      const result=await postTicket(client,actor,{ticket:{...ticket,...patch},...extra});
      await client.query("commit");
      return result;
    } catch(e) {
      await client.query("rollback");
      throw e;
    } finally { client.release(); }
  }
  const counts=async()=> (await db.query("select (select count(*)::int from orders) n,(select count(*)::int from pos_collections) cash,(select count(*)::int from food_order_bill_snapshots) bills")).rows[0];
  await assert.rejects(post({},{...ctx,owner:false,rights:["take"]}),/permissions/);
  await assert.rejects(post({},{...ctx,keys:[id(),"2","other"]}),/permissions/);
  await assert.rejects(post({total:1000}),/total/);
  await assert.rejects(post({gst:0}),/GST/);
  await assert.rejects(post({tableId:"13"}),/Table/);
  await assert.rejects(post({lines:[{...ticket.lines[0],price:900}]}),/price/);
  assert.ok((await post({shift:id()})).review);
  assert.deepEqual(await counts(),{n:0,cash:0,bills:0});
  const pair=await Promise.all([post(),post()]);
  assert.equal(pair[0].orderId,pair[1].orderId);
  assert.notEqual(pair[0].replay,pair[1].replay);
  assert.ok(pair[0].billNumber && pair[0].paid);
  const state=(await db.query("select status,kitchen_status,payment_status,billing_status from orders")).rows[0];
  assert.deepEqual(state,{status:"completed",kitchen_status:"served",payment_status:"paid",billing_status:"billed"});
  assert.equal((await db.query("select amount_minor from pos_collections")).rows[0].amount_minor,"1103");
  await db.query("update menu_items set price=88 where item_id='tea'");
  assert.ok((await post()).replay);
  await assert.rejects(post({note:"Changed"}),/already posted/);
  await assert.rejects(post({request:id()}),/price/);
  await db.query("update menu_items set price=10.50 where item_id='tea'");
  await db.query("alter table food_order_bill_snapshots add constraint deliberate_failure check (false) not valid");
  await assert.rejects(post({request:id()}));
  assert.deepEqual(await counts(),{n:1,cash:1,bills:1});
  await db.query("alter table food_order_bill_snapshots drop constraint deliberate_failure");
  const open={request:id(),bill:false,cash:false,stage:"new"};
  assert.ok((await post(open,{...ctx,owner:false,rights:["take"]})).orderId);
  await assert.rejects(post({request:id()}),/open order/);
  assert.deepEqual(await counts(),{n:2,cash:1,bills:1});
  const later={request:id(),shift:id(),tableId:null,table:"D1"};
  const period=await post(later);
  assert.ok(period.review);
  assert.ok((await post(later,ctx,{acceptPeriod:period.review})).paid);
  await db.query("delete from menu_combo_settings");
  const pairLine={id:"pair",name:"Tea for two",price:1900,qty:1,note:"",parts:"2 × Tea"};
  assert.ok((await post({request:id(),table:"D2",tableId:null,lines:[pairLine],total:1995})).paid);
  await db.query("update menu_items set is_available=false where item_id='pair'");
  if(process.env.OFFLINE_BROWSER==="1")await require("../../frontend/scripts/offline-pos-browser.cjs")({catalogue,post,ctx,db});
  await t.test("Owner legacy release is tenant scoped, atomic, audited and does not recollect or rebill",async()=>{
    const legacy=require("../utils/pos-legacy");
    for(const role of ["app_tenant_runtime","anon","authenticated","service_role"]) {
      if(!(await db.query("select 1 from pg_roles where rolname=$1",[role])).rowCount) await db.query("create role "+role);
    }
    await db.query(`create table order_rounds(${cols},order_id text);
      create table qr_order_submissions(${cols},order_id text);
      alter table hotel_staff_access add column is_active boolean default true,add column pin_hash text;
      grant select,update on all tables in schema public to app_tenant_runtime;`);
    await db.query(read("../supabase/migrations/20261223114819_pos_legacy_closures.sql"));
    const pin="517280";
    await db.query("update hotel_staff_access set pin_hash=$1",[await require("bcryptjs").hash(pin,4)]);
    for(const [num,code,state,kitchen] of [[201,"T01","completed","served"],[202,"T02","confirmed","accepted"]]) {
      await db.query("insert into restaurant_tables values($1,$2,$3,$4,$5,true,'active')",[...ctx.keys,num,code]);
      await db.query(`insert into orders(id,tenant_id,property_id,hotel_slug,order_type,order_source,table_number,
        restaurant_table_id,created_at,status,kitchen_status,payment_status,paid_at,payment_method,billing_status,items,totals)
        select $4,$1,$2,$3,'dine-in','staff',$5,$4,now()-interval '60 days',$6,$7,'paid',now()-interval '45 days',
        'COD','not_billed',items,totals from orders where billing_status='billed' limit 1`,[...ctx.keys,num,code,state,kitchen]);
    }
    const asRuntime=async fn=>{
      const client=await db.connect();
      try {
        await client.query("begin");
        await client.query("set local role app_tenant_runtime");
        await client.query("select set_config('app.tenant_id',$1,true),set_config('app.property_id',$2,true)",ctx.keys.slice(0,2));
        const result=await fn(client);
        await client.query("commit");return result;
      } catch(err){await client.query("rollback");throw err;} finally {client.release();}
    };
    const list=await asRuntime(client=>legacy.list(client,ctx));
    assert.deepEqual(list.map(r=>r.table),["T01","T02"]);
    assert.deepEqual(await legacy.list(db,{...ctx,keys:[id(),"2","other"]}),[]);
    const args={currentPin:pin,requestId:id(),items:list.map(({id,stamp})=>({id,stamp})),reason:"Release historical paid orders"};
    const close=(extra={},actor=ctx)=>asRuntime(client=>legacy.close(client,actor,{...args,...extra}));
    await assert.rejects(close({},{...ctx,owner:false}),/Only the owner/);
    await assert.rejects(close({currentPin:"111122"}),/PIN/);
    await assert.rejects(close({items:[args.items[0],args.items[0]]}),/required fields/);
    await assert.rejects(close({items:[args.items[0],{id:"202",stamp:"0".repeat(64)}]}),/changed/);
    await assert.rejects(db.query("update orders set status='legacy_closed' where id=201"),/LEGACY_CLOSURE_DENIED/);
    await db.query("insert into order_rounds values($1,$2,$3,'202')",ctx.keys);
    await assert.rejects(close(),/eligible/);
    await db.query("delete from order_rounds");
    const evidence=async()=>(await db.query("select to_jsonb(o)-'order_version'-'status' as data from orders o where id in (201,202) order by id")).rows;
    const active=async()=>(await db.query("select get_staff_active_table_order('test-inn',table_code)->>'id' as root from restaurant_tables where id in(201,202) order by id")).rows.map(r=>r.root);
    const original=await evidence(),before=await counts();
    await db.query("alter table pos_legacy_closures add constraint fail_second check(order_id<>202)");
    await assert.rejects(close(),/fail_second/);
    assert.deepEqual(await active(),["201","202"]);
    assert.equal((await db.query("select * from pos_legacy_closures")).rowCount,0);
    await db.query("alter table pos_legacy_closures drop constraint fail_second");
    const results=await Promise.all([close(),close()]);
    assert.deepEqual(results.map(r=>r.replay).sort(),[false,true]);
    await assert.rejects(close({reason:"Change request payload"}),/already used/);
    await assert.rejects(close({requestId:id()}),/eligible/);
    assert.deepEqual(await active(),[null,null]);
    assert.deepEqual(await evidence(),original);
    assert.deepEqual(await counts(),before);
    assert.equal((await db.query("select * from pos_legacy_closures")).rowCount,2);
    await assert.rejects(db.query("update orders set status='confirmed' where id=202"),/LEGACY_CLOSURE_LOCKED/);
    const hidden=await asRuntime(async client=>{
      await client.query("select set_config('app.tenant_id',$1,true)",[id()]);
      return client.query("select * from pos_legacy_closures");
    });
    assert.equal(hidden.rowCount,0);
  });
  await t.test("Real finalizer ties a discount or zero bill to its own approval, including later items",async()=>{
    const {buildTotals,buildTask6FoodBillNumber}=require("../utils/food-order-bill");
    const {price}=require("../utils/staff-approvals");
    const before=await counts();
    for(const [num,kind,extra] of [[301,"complimentary",false],[302,"discount",false],[303,"complimentary",true],[304,"discount",true]]){
      const entry=id(),original={subtotal:40,gst:2,gstPercent:5,gstPrecision:2,total:42,normalTotal:42,deliveryCharge:0};
      const approved=price({order_source:"staff",totals:original},{kind,amount:250});
      const totals={...approved,approvalId:entry};
      if(extra)Object.assign(totals,{subtotal:80,gst:approved.gst+2,normalTotal:approved.total+42,total:approved.total+42,additionRounds:2});
      const lines=[{qty:extra?2:1,price:40,lineTotal:totals.subtotal}];
      const order=(await db.query(`insert into orders(tenant_id,property_id,hotel_slug,id,status,kitchen_status,payment_status,
        billing_status,order_source,items,totals,financial_snapshot_version) values($1,$2,$3,$4,'completed','served',
        'unpaid','not_billed','staff',$5,$6,1) returning *`,[...ctx.keys,num,JSON.stringify(lines),totals])).rows[0];
      const at=new Date().toISOString(),key=id(),printed=buildTotals(order);
      const issue=(changes={})=>db.query(`select task6_finalize_order_family($1,$2,'single_bill',$3,repeat('b',64),$4,'7','owner',$5)`,
        [ctx.keys[2],num,key,at,JSON.stringify([{orderId:String(num),payloadHash:"a".repeat(64),snapshotJson:{
          documentType:"food_order_bill",provisional:false,cancelled:false,orderReference:String(num),snapshotVersion:1,templateVersion:1,
          invoiceNumber:buildTask6FoodBillNumber(order,at),billingStatus:"billed",paymentStatus:"unpaid",
          items:[{quantity:lines[0].qty,unitRate:40,amount:totals.subtotal}],totals:{...printed,...changes}}}])]);
      await db.query("insert into staff_approvals values($1,$2,$3,$4,$5,$6,'approved',$7)",
        [id(),ctx.keys[1],ctx.keys[2],entry,num,kind,{amount:250,totals:approved}]);
      await assert.rejects(issue(),/APPROVAL_MISMATCH/);
      await db.query("update staff_approvals set tenant_id=$1,decision='rejected' where id=$2",[tid,entry]);
      await assert.rejects(issue(),/APPROVAL_MISMATCH/);
      await db.query("update staff_approvals set decision='approved',order_id=$1 where id=$2",[num+1,entry]);
      await assert.rejects(issue(),/APPROVAL_MISMATCH/);
      await db.query("update staff_approvals set order_id=$1 where id=$2",[num,entry]);
      await assert.rejects(issue({discount:0}),/APPROVAL_MISMATCH/);
      await assert.rejects(issue({taxes:[{amount:3}]}),/APPROVAL_MISMATCH/);
      await issue();await issue();
      const snap=(await db.query("select snapshot_json from food_order_bill_snapshots where order_id=$1",[String(num)])).rows;
      assert.equal(snap.length,1);
      assert.equal(snap[0].snapshot_json.totals.grandTotal,(kind==="discount"?39.38:0)+(extra?42:0));
      await assert.rejects(db.query("update orders set totals='{}' where id=$1",[num]),/IMMUTABLE/);
    }
    assert.deepEqual(await counts(),{n:before.n+4,cash:before.cash,bills:before.bills+4});
  });
});
