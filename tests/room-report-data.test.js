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
