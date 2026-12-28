"use strict";
const {test}=require("node:test"),assert=require("node:assert/strict"),{randomUUID}=require("node:crypto");
const {batch,handover,reviewBookings,importRooms}=require("../routes/room-import");
const row={number:"101",floor:"",type:"",title:"",adults:2,rate:10199};
test("import has no property, availability, credential or receipt override",()=>{
  assert.ok(batch.safeParse({rows:[row]}).success);
  for(const extra of [{propertyId:5},{status:"occupied"},{rate:-100},{rate:10.9},{number:"<script>"},{adults:0}])
    assert.equal(batch.safeParse({rows:[{...row,...extra}]}).success,false);
  assert.equal(batch.safeParse({rows:[row],tenantId:randomUUID()}).success,false);
  assert.equal(handover.safeParse({rows:[{number:"101",arrival:"2027-04-01",departure:"2027-04-01",advance:1,reference:"01"}]}).success,false);
});
test("inactive grant and room limit stop the batch before creating rooms",async()=>{
  for(const rights of [{allowed:false},{allowed:true,effective:3,used:3}]){
    const db={query:async sql=>{assert.match(sql,/^select /);return {rows:[{limits:{rooms:rights}}]};}};
    await assert.rejects(importRooms(db,{}, {rows:[row]}),{ownerStatus:rights.allowed?409:403});
  }
});
test("room batch creates and audits once, with strict preview scope and read-only opening balances",{skip:!process.env.CASHIER_PG_PASSWORD},async t=>{
  const {Pool}=require("pg");
  const opt={host:"127.0.0.1",port:57419,database:"postgres",user:"postgres",password:process.env.CASHIER_PG_PASSWORD,ssl:false};
  const admin=new Pool(opt),database="rooms_"+randomUUID().replaceAll("-","");
  await admin.query("create database "+database);
  const db=new Pool({...opt,database});
  t.after(async()=>{await db.end();await admin.query("drop database "+database);await admin.end();});
  const cols="tenant_id uuid not null,property_id bigint not null,hotel_slug text not null";
  await db.query(`create schema saas_control;
    create function saas_control.owner_resources(boolean) returns jsonb language sql as $$select '{"rooms":{"allowed":true,"effective":20,"used":0}}'::jsonb$$;
    create table rooms(${cols},id bigserial primary key,room_number text not null,title text,capacity integer,max_adults int,base_price numeric,floor_id bigint,floor text not null,room_type_id bigint,is_active boolean default true,unique(hotel_slug,room_number));
    create table room_types(${cols},id bigint,name text,is_active boolean default true);
    create table hotel_floors(${cols},id bigint,floor_code text,floor_name text,is_active boolean default true);
    create table room_operation_audit(${cols},actor_id text,actor_role text,action text,target_type text,target_id text,old_value jsonb,new_value jsonb,reason text);
    create table room_bookings(${cols},room_id bigint,booking_status text,check_in_date date,check_out_date date);`);
  const a={tenantId:randomUUID(),propertyId:"1",propertySlug:"blue",actor:"11",sid:randomUUID()};
  const b={tenantId:randomUUID(),propertyId:"2",propertySlug:"red",actor:"12",sid:randomUUID()};
  await db.query("insert into hotel_floors values ($1,1,'blue',5,'GF','Ground',true)",[a.tenantId]);
  await db.query("insert into room_types values ($1,1,'blue',7,'Deluxe',true)",[a.tenantId]);
  const rows=[row,{...row,number:"102",type:"deluxe",floor:"gf"}];
  const {preview}=await importRooms(db,a,{rows});
  assert.ok(preview);
  assert.equal((await importRooms(db,a,{rows:[row,row]})).preview,null);
  assert.equal((await importRooms(db,b,{rows})).preview,null);
  await assert.rejects(importRooms(db,b,{rows,preview}),{ownerStatus:409});
  await assert.rejects(importRooms(db,a,{rows:[row],preview}),{ownerStatus:409});
  const tx=async()=>{const c=await db.connect();try{await c.query("begin");const r=await importRooms(c,a,{rows,preview});await c.query("commit");return r;}
    catch(e){await c.query("rollback");throw e;}finally{c.release();}};
  await db.query("alter table room_operation_audit add constraint probe check (false)");
  await assert.rejects(tx(),{code:"23514"});
  assert.equal((await db.query("select * from rooms")).rowCount,0);
  await db.query("alter table room_operation_audit drop constraint probe");
  const settled=await Promise.allSettled([tx(),tx()]);
  assert.equal(settled.filter(r=>r.status==="fulfilled").length,1);
  const ids=(await db.query("select id,base_price,room_type_id,floor from rooms order by room_number")).rows;
  assert.equal(ids.length,2);assert.equal(ids[1].floor,"Ground");assert.equal(ids[1].room_type_id,"7");assert.equal(ids[1].base_price,"101.99");
  assert.equal((await db.query("select * from room_operation_audit")).rowCount,2);
  await db.query("insert into room_bookings values ($1,1,'blue',$2,'confirmed','2027-02-05','2027-02-08')",[a.tenantId,ids[0].id]);
  const stay={number:"101",reference:"B1",arrival:"2027-02-01",departure:"2027-02-05",advance:12340};
  const checked=await reviewBookings(db,a,{rows:[stay,{...stay,reference:"B2",arrival:"2027-02-05",departure:"2027-02-07"}]});
  assert.equal(checked.advanceMinor,24680);assert.deepEqual(checked.issues,[[],["Existing reservation overlaps"]]);
  assert.equal((await reviewBookings(db,b,{rows:[stay]})).issues[0].length,1);
  assert.equal((await reviewBookings(db,a,{rows:[stay,stay]})).issues[0].length,2);
  assert.equal((await db.query("select * from room_bookings")).rowCount,1);
});
