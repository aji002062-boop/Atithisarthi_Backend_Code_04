"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {randomUUID,randomBytes} = require("node:crypto");
const {staffAccessSql} = require("../utils/tenant-database");
const {publicAsset,mobileOffer} = require("../utils/public-offer-image");
const origin = "https://example.supabase.co";
const imageUrl = origin+"/storage/v1/object/public/hotel-assets/demo/gallery/dinner.png";
const first = {hotelSlug:"demo",imageUrl};
test("a single role-constrained query binds the entitlement to the validated session", () => {
  const claims = {sid:randomUUID(),sub:"9007199254740993",principal_type:"hotel_staff"};
  const sql = staffAccessSql(claims, "pos","create",15000);
  assert.match(sql,/BEGIN; SET LOCAL statement_timeout = '15000ms'/);
  assert.match(sql,/9007199254740993::bigint/);
  assert.match(sql,/rolname=current_user AND rolname='app_tenant_runtime'/);
  assert.match(sql,/rolcanlogin AND NOT rolsuper AND NOT rolbypassrls/);
  assert.match(sql,/principal->>'status'='active' THEN\s+saas_control.can_use/);
  assert.match(sql,/principal->>'property_id'/);
  assert.match(sql,/COMMIT$/);
  for (const invalid of [{sid:"invalid"}, {sub:"0"}, {sub:"1.0"}, {principal_type:"platform_admin"}]) {
    assert.throws(()=>staffAccessSql({...claims,...invalid},"pos","read",15000));
  }
  assert.throws(()=>staffAccessSql(claims,"other","create",15000));
  assert.throws(()=>staffAccessSql(claims,"pos","other",15000));
  assert.throws(()=>staffAccessSql(claims,"pos","read",-1));
});
test("only first-party public hotel assets are eligible for mobile delivery",() => {
  assert.equal(publicAsset(first,"demo",origin).href,imageUrl);
  for (const url of [imageUrl+"?token=example",imageUrl.replace("demo/","second/"),
    imageUrl.replace("example.","other."),imageUrl.replace("https:","http:"),imageUrl.replace("png","svg")]) {
    assert.equal(publicAsset({...first,imageUrl:url},"demo",origin),null);
  }
  assert.equal(publicAsset(first,"other",origin),null);
});
test("mobile WebP work is shared per admitted payload and never modifies the original",async()=>{
  const sharp=require("sharp"),payload={notification:first,notifications:[first]};
  const sample=await sharp(randomBytes(144*180*3),{raw:{width:144,height:180,channels:3}}).png().toBuffer();
  let calls=0;
  const fetcher=async (url,options)=>{
    calls++;
    assert.equal(url.href,imageUrl);
    assert.equal(options.redirect,"error");
    return new Response(sample,{headers:{"content-type":"image/png"}});
  };
  const [a,b]=await Promise.all([1,2].map(()=>mobileOffer(payload,"demo",origin,fetcher)));
  assert.equal(calls,1);
  assert.equal(a.firstOfferWebp,b.firstOfferWebp);
  assert.equal((await sharp(Buffer.from(a.firstOfferWebp,"base64")).metadata()).format,"webp");
  assert.equal(payload.firstOfferWebp,undefined);
  assert.equal(a.notification.imageUrl,imageUrl);
  assert.equal(await mobileOffer(payload,"second",origin,fetcher),payload);
  await mobileOffer({...payload},"demo",origin,fetcher);
  assert.equal(calls,2);
});
test("media errors and oversized assets retain the original",async()=>{
  for(const fetcher of [async()=>{throw Error("timeout")},async()=>new Response("bad",{headers:{"content-type":"image/png","content-length":"4194304"}})]){
    const payload={notifications:[first]};
    assert.equal(await mobileOffer(payload,"demo",origin,fetcher),payload);
  }
});

test("order scope must be verified before any application query, including on reused connections", async()=>{
  const {runTenantTransaction}=require("../utils/tenant-database");
  const tenantId=randomUUID(),propertyId="9007199254740993";
  let seen=0,wrong=false;
  const sql=[];
  const pool={connect:async()=>({release(){},query:async text=>{
    sql.push(text);
    if(text.startsWith("BEGIN"))return [{},{},{rows:[{rolname:"app_tenant_runtime",rolcanlogin:true,rolsuper:false,rolbypassrls:false}]},
      {rows:[{tenant_id:tenantId,property_id:wrong?"22":propertyId}]}];
  }})};
  const run=()=>runTenantTransaction(pool,{tenantId,propertyId},()=>{seen++;},{readOnly:false,orderSetup:true,statementTimeoutMs:1000});
  await run();
  assert.equal(sql.length,2);
  assert(sql[0].includes(propertyId) && sql[0].includes(tenantId));
  assert.equal(sql[1],"COMMIT");
  wrong=true;
  await assert.rejects(run,{code:"TENANT_CONTEXT_INVALID"});
  assert.equal(sql.at(-1),"ROLLBACK");
  assert.equal(seen,1);
});

test("auth batches keep the restricted role check and reject unexpected input", () => {
  const {authLookupSql} = require("../utils/tenant-database");
  const admin={kind:"admin-session",sid:randomUUID(),principal_type:"platform_admin",sub:"44"};
  const staff={kind:"staff-candidates",slug:"hotel-123"};
  for(const input of [admin,staff]){
    const sql=authLookupSql(input,4000);
    assert.match(sql,/rolname=current_user AND rolname='app_tenant_runtime'/);
    assert.match(sql,/rolcanlogin AND NOT rolsuper AND NOT rolbypassrls/);
    assert.match(sql,/COMMIT$/);
  }
  assert.match(authLookupSql(staff,9000),/^BEGIN READ ONLY; SET LOCAL/);
  assert.match(authLookupSql(admin,9000),/task4_validate_auth_session/);
  for(const value of [{...admin,sid:"bad"},{...admin,sub:"0"},{...admin,principal_type:"hotel_staff"},
    {...staff,slug:"bad slug"},{...staff,slug:""},{...staff,kind:"other"}]){
    assert.throws(()=>authLookupSql(value,4000));
  }
});
