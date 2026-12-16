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
