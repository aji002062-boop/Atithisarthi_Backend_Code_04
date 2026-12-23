"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),{randomUUID:id}=require("node:crypto");
const {Pool}=require("pg");
const read=filename=>fs.readFileSync(path.join(__dirname,filename),"utf8");
test("Menu batch import, photos, history, guarded undo and tenant isolation",{skip:!process.env.CASHIER_PG_PASSWORD},async t=>{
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
  const cols="tenant_id uuid, property_id bigint, hotel_slug text,id bigint generated always as identity,updated_at timestamptz default clock_timestamp(),name text,description text";
  await db.query(`create schema saas_control;
    create table menu_items(${cols},category text,item_id text,item_type text,price numeric(12,2),image text,alt text,
      badge text,tag text,sort_order int,is_archived boolean default false,is_available boolean);
    create table menu_categories(${cols},category_key text,slug text,display_order int,is_active boolean,is_published boolean,staff_enabled boolean,
      website_enabled boolean,qr_enabled boolean,default_image_url text,image_alt_text text,default_thumbnail_url text,image_storage_path text);
    grant usage on schema saas_control to app_tenant_runtime;
    grant select,insert,update on menu_items,menu_categories to app_tenant_runtime;
    create function saas_control.owner_resources(writing boolean) returns jsonb language sql as $$
      select jsonb_build_object('items',jsonb_build_object('used',(select count(*) from menu_items where tenant_id=current_setting('app.tenant_id')::uuid),
        'effective',202,'allowed',current_setting('app.allowed')='yes'),'categories',jsonb_build_object('used',0,'effective',10,'allowed',true))
      $$;`);
  await db.query(read("../supabase/migrations/20261223092515_menu_batch_history.sql"));
  const a=[id(),1,"alpha"],b=[id(),2,"bravo"];
  let current=a,role="owner",allowed=true,photos=0;
  const express=require("express"),app=express();
  const {attachTenantRequestContext}=require("../utils/tenant-request-context");
  const {buildCatalogueRouter,photoBytes}=require("../routes/staff-catalogue");
  app.use(express.json({limit:"1mb"}));
  const auth=(req,res,next)=>{
    const [tenantId,propertyId,propertySlug]=current;
    attachTenantRequestContext(req,{tenantId,propertyId,propertySlug,source:"staff_jwt_hotel"});
    req.authPrincipal={tenant_id:tenantId,property_id:propertyId,principal_type:"hotel_staff",hotel_slug:propertySlug,principal_id:"7",role};
    req.staffHotelSlug=propertySlug;req.staffRole=role;req.authSession={session_id:id()};
    req.staffPlan={allowed:true,managed:true,commercialActive:true,capabilities:{pos:true}};next();
  };
  async function transaction(ctx,fn){
    const client=await db.connect();
    try{
      await client.query("begin;set local role app_tenant_runtime");
      await client.query("select set_config('app.tenant_id',$1,true),set_config('app.property_id',$2,true),set_config('app.allowed',$3,true)",[ctx.tenantId,ctx.propertyId,allowed?"yes":"no"]);
      const value=await fn(client);await client.query("commit");return value;
    }catch(e){await client.query("rollback");if(!e.catalogueStatus&&e.code!=="23505")console.log("Fixture",e.message);throw e;}
    finally{client.release();}
  }
  const storePhoto=async file=>{
    const bytes=await photoBytes(file,"items");
    assert.equal(bytes.subarray(8,12).toString(),"WEBP");photos++;
    return {url:"/photo/"+id(),undo:async()=>{photos--;}};
  };
  app.use("/api/staff/catalogue",buildCatalogueRouter({auth,transaction,storePhoto}));
  const server=app.listen(0,"127.0.0.1");await require("node:events").once(server,"listening");
  const base="http://127.0.0.1:"+server.address().port;
  const call=async(data,status=200,path="")=>{
    const r=await fetch(base+"/api/staff/catalogue/bulk"+path,data?{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(data)}:{});
    const answer=await r.json();assert.equal(r.status,status,answer.message);return answer;
  };
  const dish={code:"QA1",name:"Dal",category:"Main",price:11550,description:"",tag:"veg",active:true};
  const create=rows=>({request:id(),operation:"import",newCategories:["Main"],rows});
  try{
    role="reception";await call(create([dish]),403);await call(null,403);role="owner";allowed=false;
    await call(create([dish]),403);allowed=true;
    await call(create([dish,{...dish,code:"QA2"}]),409);
    await call(create([{...dish,price:123.1}]),400);
    assert.equal((await call()).categories.length,0);
    if(process.env.MENU_BROWSER){
      await require("./menu-browser.cjs")(app,base);
      assert.equal(photos,200);
      const snap=await call();assert.equal(snap.rows.length,200);
      assert.equal(new Set(snap.rows.map(x=>x.image)).size,200);
      assert.equal(snap.categories.length,8);
      assert.equal(snap.rows.find(x=>x.code==="M001").price,105);
      assert.equal((await db.query("select count(*) from menu_categories where is_published or qr_enabled or website_enabled")).rows[0].count,"0");
      await call(create([dish,{...dish,name:"Tea",code:"T1"},{...dish,name:"Coffee",code:"T2"}]),409);
    }
    await call(create([dish,{...dish,name:"Coffee",code:"T2"}]));
    const aRows=(await call()).rows.filter(x=>["QA1","T2"].includes(x.code));
    const files=new FormData(),beforePhotos=photos;
    files.append("entry",JSON.stringify({operation:"photos",request:id(),rows:aRows.map(({id,stamp})=>({id,stamp}))}));
    const png=await require("sharp")({create:{width:2,height:2,channels:3,background:"#aaaaaa"}}).png().toBuffer();
    files.append("photo",new Blob([png]),"test.png");files.append("photo",new Blob(["bad image"]),"error.png");
    assert.equal((await fetch(base+"/api/staff/catalogue/bulk",{method:"POST",body:files})).status,400);
    assert.equal(photos,beforePhotos,"bad group must clean up the first object");
    const prices={request:id(),operation:"prices",rows:aRows.map(x=>({id:x.id,stamp:x.stamp,before:11550,after:13000}))};
    await call(prices);await call(prices,409);
    const history=(await call(null,200,"?history=1")).history;
    assert.equal(history[0].id,prices.request);
    const undo={request:id(),operation:"undo",original:prices.request};
    current=b;
    assert.equal((await call()).rows.length,0);assert.equal((await call(null,200,"?history=1")).history.length,0);
    await call(null,404,"?detail="+prices.request);await call(undo,404);
    await call(create([dish]));await call({...prices,request:id()},409);
    assert.equal((await transaction({tenantId:b[0],propertyId:b[1]},c=>c.query("select from menu_batches where tenant_id=$1",[a[0]]))).rowCount,0);
    current=a;
    await db.query("update menu_items set price=135,updated_at=clock_timestamp() where id=$1",[aRows[0].id]);
    await call(undo,409);
    assert.equal((await call()).rows.find(x=>x.id===aRows[1].id).price,130);
    console.log("Verified permission denial, atomic rollback, scoped history, stale undo and cross-tenant denial");
  }finally{server.close();server.closeAllConnections();}
});
