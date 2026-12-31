"use strict";
const {test}=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),crypto=require("node:crypto");
const {randomUUID}=crypto;
require("./fixtures/payment-env");
const rootKey=randomUUID();
Object.assign(process.env,{REFRESH_TOKEN_HMAC_SECRET:rootKey,ACCESS_TOKEN_SECRET:randomUUID(),AUTH_SESSION_ISSUANCE_ENABLED:"true",
  TENANT_RUNTIME_ENABLED:"true",TENANT_DATABASE_URL:"https://database.invalid",TASK8_CONTROL_PLANE_ENABLED:"true"});
const bcrypt=require("bcryptjs"),OTP=require("otpauth");
const {createSecurity,checkPassword}=require("../saas/founder-security");
const {createSaasStore}=require("../saas/store");
const tenant="11111111-1111-4111-8111-111111111111",other=randomUUID();
const pg=require("pg");
test("password rules reject weak, reused and truncated credentials",()=>{
  const original=randomUUID();
  for(const p of [original,"simple","password123456","A".repeat(90),"🙂".repeat(23)])assert.equal(checkPassword(p,original,"a@b.invalid"),false);
  assert.ok(checkPassword(randomUUID(),original,"a@b.invalid"));
});
test("isolated founder flows",{skip:process.env.FOUNDER_ISOLATED_CLUSTER!=="1"||!process.env.CASHIER_PG_PASSWORD},async t=>{
 const base={user:"postgres",host:"127.0.0.1",port:57419,ssl:false,password:process.env.CASHIER_PG_PASSWORD};
 const admin=new pg.Pool({...base,database:"postgres"}),name="founder_"+randomUUID().replaceAll("-","");
 await admin.query("create database "+name);
 const db=new pg.Pool({...base,database:name});
 t.after(async()=>{await db.end();await admin.query("drop database "+name);await admin.end()});
 await db.query(fs.readFileSync(path.join(__dirname,"fixtures/founder.sql"),"utf8"));
 for(const feature of ["founder_security","founder_documents_revenue"]){
  const file=fs.readdirSync(path.join(__dirname,"../supabase/migrations")).find(f=>f.endsWith("_"+feature+".sql"));
  const sql=fs.readFileSync(path.join(__dirname,"../supabase/migrations",file),"utf8");
  try{await db.query("begin;\n"+sql+"\ncommit;");}catch(e){throw Error(e.message+" "+e.where+" "+e.position)}
 }
 async function tx(work,{readOnly=false}={}){
   const c=await db.connect();
   try{await c.query((readOnly?"begin read only":"begin")+";set local role app_tenant_runtime");const r=await work(c);await c.query("commit");return r;}
   catch(e){await c.query("rollback");throw e;}finally{c.release();}
 }
 const password=randomUUID(),hash=await bcrypt.hash(password,5),email="test@founder.invalid";
 const user={id:1,principal_id:1,email,password_hash:hash};
 const sessions={getAdminLoginPrincipal:async()=>user};
 const sec=createSecurity({root:rootKey,sessions,transaction:tx});
 const sid=randomUUID(),old=randomUUID(),outside=randomUUID();
 const req={authPrincipal:user,authSession:{session_id:sid,version:1}};
 const scoped={authSession:{session_id:outside,version:1}};
 await db.query("insert into admin_users(id,email,password_hash) values(1,$1,$2),(2,'other@founder.invalid',$2)",[email,hash]);
 await db.query("insert into auth_sessions(id,admin_user_id,principal_type) values($1,1,'platform_admin'),($2,1,'platform_admin'),($3,2,'platform_admin')",[sid,old,outside]);
 const act=(action,extra={})=>sec.account(req,{password,action,...extra});
 const status=()=>sec.account(req);
 await t.test("new login and session list are scoped",async()=>{
   assert.equal((await status()).sessions.length,2);
   assert((await sec.login(user,"",async()=>true)).session);
   await assert.rejects(tx(c=>c.query("select * from founder_private.factors")),{code:"42501"});
   await assert.rejects(act("stage",{password:randomUUID()}),{code:"TASK8_REAUTHENTICATION_FAILED"});
 });
 await t.test("a staged key expires and belongs to one session",async()=>{
   const pending=await act("stage");
   const code=new OTP.TOTP({secret:pending.setup}).generate();
   await assert.rejects(sec.account({...req,authSession:{session_id:old,version:1}},{action:"activate",password,code}),{code:"TASK8_FACTOR_CHANGED"});
   await db.query("update founder_private.factors set pending_until=now()-interval '1 second' where actor=1");
   await assert.rejects(act("activate",{code}),{code:"TASK8_FACTOR_CHANGED"});
 });
 const setup=await act("stage");
 const otp=new OTP.TOTP({secret:setup.setup});
 const code=otp.generate();
 await t.test("pending secret is sealed and setup requires a valid OTP",async()=>{
   assert.match(setup.qr,/^data:image\/png;base64,/);
   const saved=(await db.query("select pending from founder_private.factors")).rows[0];
   assert(!saved.pending.includes(setup.setup));
   assert.equal((await status()).enabled,false);
   await assert.rejects(act("activate",{code:"bad"}),{code:"TASK8_FACTOR_REJECTED"});
 });
 const recovery=(await act("activate",{code})).codes;
 await t.test("activation revokes other sessions only and prevents login replay",async()=>{
  assert.equal(recovery.length,10);
  assert.equal((await status()).sessions.length,1);
  assert((await sec.login(user,"")).required);
  assert((await sec.login(user,code)).invalid);
  assert((await sec.login(user,"not-a-code")).invalid);
  await assert.rejects(db.query("insert into auth_sessions(id,admin_user_id,principal_type) values(gen_random_uuid(),1,'platform_admin')"),{code:"42501"});
  assert.equal((await db.query("select id from auth_sessions where admin_user_id=2 and revoked_at is null")).rowCount,1);
 });
 await t.test("a recovery code can issue only one new login",async()=>{
   const run=()=>sec.login(user,recovery[0],async()=>true);
   const pair=await Promise.all([run(),run()]);
   assert.equal(pair.filter(x=>x.session).length,1);
   assert.equal((await status()).remaining,9);
 });
 const store=createSaasStore(tx);
 const year=Number(new Intl.DateTimeFormat("en",{year:"numeric",timeZone:"Asia/Kolkata"}).format(new Date()));
 await t.test("analytics cannot cross a scoped grant",async()=>{
   await assert.rejects(store.revenue(scoped,year),{code:"42501"});
   const report=await store.revenue(req,year);
   assert.equal(report.months.length,12);assert.equal(report.mrr,0);
 });
 const invoice=randomUUID(), contract=randomUUID(),domain=randomUUID(),plan=randomUUID();
 await db.query("insert into tenants values ($1,'Narmada QA','active'),($2,'Guest QA','active')",[tenant,other]);
 await db.query("insert into hotels values ($1,17,'narmada-qa',true)",[tenant]);
 await db.query("insert into saas_control.tenant_lifecycle values ($1,17,'hotel_restaurant','approved_for_test','{}',$2,2,null,now()),($3,18,'hotel','approved_for_test',null,null,3,null,now())",[tenant,domain,other]);
 await db.query("insert into saas_control.domains values ($1,17,$2,'example.invalid')",[domain,tenant]);
 const snapshot={name:"Premium plan",interval:"year",capabilities:{pos:true,pms:true},documentMode:"private_offline",taxBps:1800,method:"cash",referenceEnd:"0082",reason:"internal memo"};
 await db.query("insert into saas_control.contracts values ($1,$2,'paid',$3,$4)",[contract,tenant,plan,snapshot]);
 await db.query("insert into saas_control.subscriptions values ($1,'paid_active',now()+interval '1 year',null,$2)",[tenant,contract]);
 await db.query("insert into saas_control.plan_versions values ($1,'INR',true,120000,1800)",[plan]);
 await db.query("insert into saas_control.invoices values ($1,'SH-01',$2,$3,now(),now(),now()+interval '1 year',120000,21600,141600,$4), (gen_random_uuid(),'TEST',$2,$3,now(),now(),now()+interval '1 month',100,0,100,'{}')",[invoice,tenant,contract,snapshot]);
 await db.query("insert into saas_control.credits values ($1,$2,now(),3500)",[tenant,invoice]);
 // Apply over historical TEST and paid receipts to check the no-backfill guarantee.
 const migrationRoot=path.join(__dirname,"../supabase/migrations");
 const migration=fs.readdirSync(migrationRoot).find(f=>f.endsWith("_subscription_gst.sql"));
 await db.query("begin;\n"+fs.readFileSync(path.join(migrationRoot,migration),"utf8")+"\ncommit;");
 await t.test("pending amounts require reviewed tax and count separately",async()=>{
   await db.query("update saas_control.subscriptions set status='pending_payment'");
   await db.query("update saas_control.invoices set snapshot=$1 where number='TEST'",[snapshot]);
   const pending=await store.revenue(req,year);
   assert.equal(pending.active,0);assert.equal(pending.pending[0].amount,141600);
   await db.query("update saas_control.plan_versions set tax_reviewed=false");
   assert.equal((await store.revenue(req,year)).pending.length,0);
   await db.query("update saas_control.plan_versions set tax_reviewed=true; update saas_control.subscriptions set status='paid_active'; update saas_control.invoices set snapshot='{}' where number='TEST'");
 });
 const {links,render}=require("../saas/founder-documents");
 await t.test("receipts, tax, annual MRR, credits and paid growth exclude simulations",async()=>{
   const r=await store.revenue(req,year);
   const sum=k=>r.months.reduce((n,m)=>n+m[k],0);
   assert.deepEqual([sum('receipts'),sum('gross'),sum('tax'),sum('credits'),sum('newPaid'),r.active,r.mrr,r.arr],[1,141600,21600,3500,1,1,10000,120000]);
   const prior=await store.revenue(req,year-1);
   assert(!prior.months.some(x=>x.gross));
 });
 await t.test("tenant-owned invoices and live-only guest links",async()=>{
   await assert.rejects(store.founderDocument(req,{tenantId:other,invoiceId:invoice}),{code:"42501"});
   await assert.rejects(store.founderDocument(scoped,{tenantId:other}),{code:"42501"});
   const bill=await store.founderDocument(req,{tenantId:tenant,invoiceId:invoice});
   assert.equal(bill.total,141600);assert.equal(bill.credit,3500);assert(!JSON.stringify(bill).includes("internal memo"));
   const h=await store.founderDocument(req,{tenantId:tenant});
   assert.equal(links(h).length,4);
   // A broad subscription may cover both modules on a single-purpose business.
   const sections=type=>links({...h,type}).map(([label])=>label);
   assert.deepEqual(sections("restaurant"),["Staff sign-in","Guest website","Menu"]);
   assert.deepEqual(sections("hotel"),["Staff sign-in","Guest website","Rooms"]);
   assert.deepEqual(sections("unknown"),["Staff sign-in","Guest website"]);
   assert.equal(links({...h,pos:false,pms:false}).length,2);
   assert.equal(links({...h,site:"user@bad.invalid"}).length,1);
   assert.equal(links({...h,access:false}).length,0);
   for(const value of [h,bill,{...bill,paid:false,business:"साई राज Hotel"}]){
     const pdf=await render(value);assert.equal(pdf.subarray(0,5).toString(),"%PDF-");
     assert.equal((pdf.toString("latin1").match(/\/Type \/Page\b/g)||[]).length,1);
   }
   await db.query("update saas_control.tenant_lifecycle set previous_routing=null where tenant_id=$1",[tenant]);
   assert.equal(links(await store.founderDocument(req,{tenantId:tenant})).length,1);
   await db.query("update saas_control.tenant_lifecycle set previous_routing='{}' where tenant_id=$1",[tenant]);
 });
 const fiscalId=await require("./subscription-gst.cjs")(t,{db,store,tx,req,scoped,tenant,other,contract,invoice});
 await t.test("database rate limit, replacing codes, revoking one device and resetting password",async()=>{
   await db.query("update founder_private.factors set attempts=0 where actor=1");
   for(let n=0;n<5;n++)assert((await sec.login(user,"invalid")).invalid);
   assert((await sec.login(user,recovery[1])).blocked);
   await db.query("update founder_private.factors set blocked_until=now()-interval '1 minute' where actor=1");
   const fresh=(await act('codes',{code:recovery[1]})).codes;
   assert((await sec.login(user,recovery[2])).invalid);
   await sec.login(user,fresh[1],async transaction=>transaction(c=>c.query("select public.task4_create_auth_session($1,'platform_admin',1,gen_random_uuid(),null,now()+interval '1 hour',now()+interval '2 days',null,null)",[randomUUID()])));
   const otherSession=(await status()).sessions.find(x=>!x.current);
   assert.equal((await act('revoke',{code:fresh[2],ref:otherSession.ref})).revoked,1);
   await act("disable",{code:fresh[3]});assert.equal((await status()).enabled,false);
   const newPass=randomUUID();await act("password",{newPassword:newPass});
   await assert.rejects(status(),{code:"42501"});
   const v=(await db.query("select password_hash from admin_users where id=1")).rows[0];
   assert(await bcrypt.compare(newPass,v.password_hash));assert(!await bcrypt.compare(password,v.password_hash));
   assert.equal((await db.query("select count(*)::int n from auth_sessions where admin_user_id=2 and revoked_at is null")).rows[0].n,1);
   await db.query("update admin_users set password_hash=$1 where id=1",[hash]);
 });
 if(process.env.FOUNDER_BROWSER==='1'){
   const browserQA=require("./founder-browser.cjs");
   await t.test("Chrome founder workflow through the API",async()=>browserQA({db,tx,store,user,password,tenant,invoice,fiscalId}));
 }
});
