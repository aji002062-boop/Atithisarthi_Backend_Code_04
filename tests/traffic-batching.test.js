"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {createReadBatcher,isDatabaseUnavailable}=require("../utils/tenant-read-batch");
const {runtimePoolLimit}=require("../utils/tenant-database");

test("session pool reserves headroom and respects smaller configured limits",()=>{
  const dsn="postgres://runtime@shared.pooler.supabase.com:5432/postgres";
  assert.equal(runtimePoolLimit(dsn,10),6);
  assert.equal(runtimePoolLimit(dsn,3),3);
  assert.equal(runtimePoolLimit(dsn.replace("5432","6543"),10),10);
  assert.equal(runtimePoolLimit("postgres://localhost:5432/x",12),12);
});

test("capacity and connectivity errors do not invalidate credentials",()=>{
  for (const code of ["XX000","53300","57P01","08006","ETIMEDOUT","TENANT_BATCH_INVALID"]) {
    assert.ok(isDatabaseUnavailable({code}));
  }
  for (const code of ["AUTH_SESSION_REVOKED","AUTH_SESSION_INVALID","TOKEN_EXPIRED","42501"]) {
    assert.equal(isDatabaseUnavailable({code}),false);
  }
});

test("bounded batches preserve result ownership, session and tenant, and never replay",async()=>{
  const schedule=createReadBatcher({delay:2,capacity:3});
  const calls=[];
  const pool={async query(sql){
    calls.push(sql);
    return sql.split(";\n").flatMap(tag=>[{command:"BEGIN"},{command:"SELECT",rows:[{tag}]},{command:"COMMIT"}]);
  }};
  const read=(key,tag)=>schedule(pool,key,tag,["BEGIN","SELECT","COMMIT"]);
  const out=await Promise.all([read("hotel1","a"),read("hotel2","b"),read("hotel1","c"),
    read("hotel1","d"),read("hotel1","e"),read("session1","f"),read("session2","g")]);
  assert.deepEqual(out.map(x=>x[1].rows[0].tag),["a","b","c","d","e","f","g"]);
  assert.deepEqual(calls.sort(),["a;\nc;\nd","b","e","f","g"]);
  await read("hotel1","a");
  assert.equal(calls.length,6);
});

test("failed and truncated batches return no partial result and release their queue",async()=>{
  const schedule=createReadBatcher({capacity:2});
  let count=0;
  const pool={async query(){
    if(++count===1)throw Object.assign(new Error("capacity"),{code:"XX000"});
    return [{command:"SELECT"}];
  }};
  const read=()=>schedule(pool,"property","test",["SELECT"]);
  for (const code of ["XX000","TENANT_BATCH_INVALID"]){
    const pair=await Promise.allSettled([read(),read()]);
    assert.ok(pair.every(x=>x.status==="rejected"&&x.reason.code===code));
  }
  assert.deepEqual(await read(),[{command:"SELECT"}]);
});

test("order projection preserves nullable fields, financial fractions and nested rounds",()=>{
  const {decodeOrderHistory,STAFF_ORDER_LIST_FIELDS,scopedOrdersSql} = require("../utils/staff-order-projection");
  const cols=STAFF_ORDER_LIST_FIELDS.split(",");
  const order=Object.fromEntries(cols.map((col,i)=>[col,i]));
  Object.assign(order,{items:[{qty:1,id:"tea",orderRoundSequence:2}],totals:{gst:0.15},paid_at:null});
  const values=cols.map(col=>order[col]);
  assert.deepEqual(decodeOrderHistory(values),order);
  assert.throws(()=>decodeOrderHistory(values.slice(1)));
  assert.ok(scopedOrdersSql({}).includes("jsonb_build_array("+cols.map(col=>"o."+col).join(",")+") AS ticket"));
  assert.ok(scopedOrdersSql({kitchen:true}).includes("to_jsonb(o) AS ticket"));
});

test("only a negotiated order list compresses and its decoded JSON is identical", async () => {
  const {sendOrderList}=require("../utils/staff-order-response");
  const payload={orders:Array(110).fill({id:7,hotelSlug:"demo",items:[{name:"Coffee",qty:3}],financialsVisible:false})};
  for (const accepts of ["gzip","identity",null]) {
    const headers={};
    const res={vary:name=>headers.vary=name,set:(k,v)=>headers[k]=v,send:x=>x,json:x=>x};
    const req={headers:{"accept-encoding":accepts},acceptsEncodings:()=>accepts};
    const result=await sendOrderList(req,res,payload);
    assert.equal(headers.vary,"Accept-Encoding");
    if(accepts==="gzip"){
      assert.equal(headers["Content-Encoding"],"gzip");
      assert.deepEqual(JSON.parse(require("node:zlib").gunzipSync(result)),payload);
      assert.equal(await sendOrderList(req,res,{orders:[]}).then(x=>x.orders.length),0);
    }else{
      assert.equal(result,payload);
      assert.equal(headers["Content-Encoding"],undefined);
    }
  }
});

test("verified property selects a queue, every request keeps its own principal and capability",async()=>{
  const {staffAccessBatchKey,staffAccessSql}=require("../utils/tenant-database");
  const {randomUUID}=require("node:crypto");
  const a={tenant_id:randomUUID(),property_id:"4",sid:randomUUID(),sub:"12",principal_type:"hotel_staff"};
  const b={...a,sid:randomUUID(),sub:"13"};
  assert.equal(staffAccessBatchKey(a),staffAccessBatchKey(b));
  assert.notEqual(staffAccessBatchKey(a),staffAccessBatchKey({...a,property_id:"5"}));
  assert.notEqual(staffAccessBatchKey(a),staffAccessBatchKey({...a,tenant_id:randomUUID()}));
  assert.throws(()=>staffAccessBatchKey({...a,property_id:"4:5"}));
  const schedule=createReadBatcher({capacity:2});
  const commands=["BEGIN","SET","SELECT","COMMIT"];
  const pool={async query(sql){
    const parts=sql.split("COMMIT").slice(0,2);
    return parts.flatMap((part,i)=>{
      const principal=i?b:a;
      assert.ok(part.includes(principal.sid));
      assert.ok(!part.includes((i?a:b).sid));
      assert.ok(part.includes(i?"'pms'":"'pos'"));
      return commands.map(command=>({command,rows:command==="SELECT"?[{principal}]:[]}));
    });
  }};
  const results=await Promise.all([a,b].map((c,i)=>schedule(pool,staffAccessBatchKey(c),
    staffAccessSql(c,i?"pms":"pos","read",5000,true),commands)));
  assert.deepEqual(results.map(x=>x[2].rows[0].principal),[a,b]);
});

test("candidate lookup latency or failure cannot mix simultaneous staff sign-ins",async()=>{
  const {matchStaffPin}=require("../utils/staff-pin-match");
  const bcrypt=require("bcryptjs");
  const row={pin_hash:bcrypt.hashSync("fixture",4)};
  const lookups=await Promise.allSettled([
    matchStaffPin(Promise.reject(new Error("lookup failed")),"fixture"),
    matchStaffPin(Promise.resolve([row]),"fixture"),
    matchStaffPin(Promise.resolve(null),"fixture")
  ]);
  assert.equal(lookups[0].status,"rejected");
  assert.equal(lookups[1].value,row);
  assert.equal(lookups[2].value,null);
});

test("persistent shared pool capacity rejection queues reads on live connections only",async()=>{
  const {prepareStaffPool}=require("../utils/tenant-database");
  const setup=(sharedSessionPool,code,slots)=>({
    sharedSessionPool,options:{min:6,max:6},totalCount:slots,idleCount:slots,waitingCount:0,
    async query(){throw Object.assign(new Error("test fixture"),{code})}
  });
  const limited=setup(true,"XX000",4);
  const waits=[];
  await prepareStaffPool(limited,async n=>waits.push(n));
  assert.deepEqual(waits,[3000,7000,12000]);
  assert.deepEqual(limited.options,{min:4,max:4});
  for (const pool of [setup(true,"XX000",0),setup(false,"53300",4),setup(true,"42501",4)]) {
    await assert.rejects(prepareStaffPool(pool,async()=>{}));
    assert.deepEqual(pool.options,{min:6,max:6});
  }
});
