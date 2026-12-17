"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {EventEmitter} = require("node:events");
const {subscribeToNotificationEvents, publishOrderChange} = require("../utils/notification-live");
test("only opted-in current kitchen sessions receive the fresh projection", async t => {
  function subscribe(context) {
    const request = new EventEmitter();
    const received = [];
    const response = {
      write(data) { if (data.includes("order_changed")) received.push(JSON.parse(data.split("data: ")[1])); },
      end() { request.emit("close"); }
    };
    t.after(subscribeToNotificationEvents({request,response,context:{
      hotelSlug:"first",canUseFood:true,stillAuthorized:async()=>true,...context
    }}));
    return received;
  }
  const readKitchenChange = async id => ({orderId:String(id),tickets:[{id}]});
  const allowed = subscribe({readKitchenChange});
  const regular = subscribe({});
  const denied = subscribe({readKitchenChange,stillAuthorized:async()=>false});
  const other = subscribe({readKitchenChange,hotelSlug:"second"});
  const unavailable = subscribe({readKitchenChange:async()=>{throw new Error("offline")}});
  const mismatched = subscribe({readKitchenChange:()=>readKitchenChange(3)});
  const unmanaged = subscribe({readKitchenChange,stillAuthorized:undefined});
  publishOrderChange("first",45);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(allowed[0].kitchen,await readKitchenChange(45));
  assert.equal(denied.length,0);
  assert.equal(other.length,0);
  for(const raw of [regular,unavailable,mismatched,unmanaged]) {
    assert.equal(raw.length,1);
    assert.equal(raw[0].kitchen,undefined);
    assert.equal(raw[0].orderId,undefined);
  }
});

test("a committed projection stays internal and denied or unrelated streams never receive its tickets",async t=>{
  const projection={tenantId:"internal",getTickets:()=>[{id:"79"}]};
  const connect=(hotelSlug,stillAuthorized,readKitchenChange)=>{
    const rows=[],request=new EventEmitter();
    const response={write(line){if(line.includes("order_changed"))rows.push(JSON.parse(line.split("data: ")[1]));},end(){request.emit("close");}};
    t.after(subscribeToNotificationEvents({request,response,context:{hotelSlug,canUseFood:true,stillAuthorized,readKitchenChange}}));
    return rows;
  };
  const read=async(orderId,source)=>({orderId,tickets:source.getTickets()});
  const kds=connect("one",async()=>true,read);
  const regular=connect("one",async()=>true);
  const denied=connect("one",async()=>false,read);
  const other=connect("two",async()=>true,read);
  publishOrderChange("one","79",projection);
  await new Promise(done=>setImmediate(done));
  assert.deepEqual(kds[0].kitchen.tickets,[{id:"79"}]);
  assert.equal(denied.length+other.length,0);
  assert.equal(regular[0].kitchen,undefined);
  assert(!JSON.stringify([kds,regular]).includes("internal"));
});

test("a fresh stream decision belongs to one delivery and stays off the wire",async t=>{
  const {staffAccessSql}=require("../utils/tenant-database");
  const sql=staffAccessSql({sid:require("crypto").randomUUID(),sub:"1",principal_type:"hotel_staff"},
    "pos","read",15000,"kitchen-event");
  assert.equal(sql.match(/task4_validate_auth_session/g).length,1);
  assert.equal(sql.match(/saas_control.can_use/g).length,2);
  assert.match(sql,/'continuity'::text,'read'::text/);
  const request=new EventEmitter(), received=[], checked=[];
  const response={write(line){if(line.includes("order_changed")) received.push(line)},end(){request.emit("close")}};
  const context={hotelSlug:"example",canUseFood:true,
    readKitchenChange:async (id,projection,onAccess)=>{
      if(id===1) onAccess({secret:"internal"});
      return {orderId:String(id),tickets:[{id}]};
    },
    stillAuthorized:async access=>{checked.push(access?.secret);return !!access;}
  };
  t.after(subscribeToNotificationEvents({request,response,context}));
  publishOrderChange("example",1);
  await new Promise(done=>setImmediate(done));
  publishOrderChange("example",2);
  await new Promise(done=>setImmediate(done));
  assert.deepEqual(checked,["internal",undefined]);
  assert.equal(received.length,1);
  assert.ok(!received[0].includes("internal"));
});

test("initial active board preserves pending add-on rounds and the authenticated scope",()=>{
  const {staffAccessSql}=require("../utils/tenant-database");
  const {scopedOrdersSql}=require("../utils/staff-order-projection");
  const sql=staffAccessSql({sid:require("crypto").randomUUID(),sub:"1",principal_type:"hotel_staff"},
    "pos","read",15000,"active-kitchen");
  assert.match(sql,/principal->>'kds_role' = 'kitchen'/);
  assert.match(sql,/decision->>'allowed' = 'true'/);
  assert.ok(sql.indexOf("LIMIT 120") < sql.indexOf("OR batches.open_round IS TRUE"));
  assert.equal(sql.split("auth.principal->>'hotel_slug'").length-1,4);
  assert.ok(!sql.includes("$1"));
  assert.ok(!sql.includes("customer_phone"));
  const history=scopedOrdersSql({kitchen:true,activeOnly:false});
  assert.ok(!history.includes("OR batches.open_round IS TRUE"));
  assert.ok(history.includes("LIMIT $4"));
});
