"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {createReadBatcher,isDatabaseUnavailable}=require("../utils/tenant-read-batch");
const {runtimePoolLimit}=require("../utils/tenant-database");

test("session pool reserves headroom and respects smaller configured limits",()=>{
  const dsn="postgres://runtime@shared.pooler.supabase.com:5432/postgres";
  assert.equal(runtimePoolLimit(dsn,10),8);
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
