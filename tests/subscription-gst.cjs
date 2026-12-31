"use strict";
const assert=require("node:assert/strict"),{randomUUID}=require("node:crypto");
const gst=require("../saas/subscription-gst");
const {render}=require("../saas/founder-documents");
const makeId=(st,pan)=>{
 const first=st+pan+"1Z";
 return first+Array.from("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ").find(s=>gst.validGstin(first+s,st));
};
const seller={mode:"regular",name:"QA Software",address:"Test Road, Bhopal",state:"23",pin:"462001",gstin:makeId("23","AAAAA0000A"),
  series:"SH",signatory:"QA Representative",rateBps:1800,sac:"998313",standard:true};
const buyer={mode:"unregistered",name:"QA Recipient",address:"Sample Street, Indore",pin:"452001",state:"23"};
module.exports=async function(t,{db,store,tx,req,scoped,tenant,other,contract,invoice}){
 const load=(r=req,tenantId=tenant)=>store.legalBilling(r,{tenantId});
 const save=(action,details,version=0,r=req,tenantId=tenant)=>store.legalBilling(r,{action,tenantId,version,details});
 const read=invoiceId=>store.founderDocument(req,{tenantId:tenant,invoiceId});
 const insert=async({rate=1800,net=199900,at="2026-05-31T00:00:00+05:30",via=db,sim=false}={})=>{
  const id=randomUUID();
  const snapshot={name:"Premium",documentMode:sim?"test":"private_offline",interval:"month",taxBps:rate,taxReviewed:true,method:"bank",referenceEnd:"0034"};
  const tax=Math.round(net*rate/10000);
  await via.query("insert into saas_control.invoices(id,number,tenant_id,contract_id,created_at,period_start,period_end,amount_minor,tax_minor,total_minor,snapshot) values ($1,$2,$3,$4,$5,$5,$5::timestamptz+interval '1 month',$6,$7,$8,$9)",
    [id,"SH-"+id,tenant,contract,at,net,tax,tax+net,snapshot]);
  return id;
 };
 await t.test("private GST rehearsal uses the tax trigger and restores profiles, invoices and the register",async()=>{
   // The fixture supplies only the unrelated control-plane command envelope.
   // Fiscal reads, profile writes, savepoints and invoice triggers use PostgreSQL.
   const {previewTerms}=require("../saas/term-rehearsal");
   const {response}=require("../saas/gst-rehearsal");
   const conn=await db.connect();
   const info={tenantId:tenant,privateClient:true,managed:true,commercialActivation:false,isPubliclyActive:false,
    legacyEnrolled:false,displayName:"Example QA",state:"suspended",propertySlug:"qa-demo",revision:1};
   const selection={tenantId:tenant,contractId:contract,includeGst:true};
   const c={query:async(sql,args)=>{
     const ret=result=>({rows:[{result}]});
     if(sql.includes("issue_stepup"))return ret({token:randomUUID()});
     if(!sql.toLowerCase().startsWith("select saas_control.execute"))return conn.query(sql,args);
     const op=args[2],payload=JSON.parse(args[3]);
     if(op==="plans.create")return ret({...payload,planVersionId:randomUUID()});
     if(op==="plans.list")return ret({plans:[]});
     const n=(await conn.query("select count(*)::int n from saas_control.gst_issues")).rows[0].n;
     if(op==="tenants.get")return ret({tenant:info,domains:[],release:{publicEnabled:false},invoices:Array(n),
       subscription:{contractId:n?contract+"-"+n:contract,status:"expired",recordedStatus:n?"paid_active":"trialing",
       contract:{interval:"month",amountMinor:199900,currency:"INR",taxReviewed:true}}});
     assert.equal(op,"subscriptions.change");
     if(n===1&&payload.reference===c.first)throw Object.assign(Error(),{code:"23505",constraint:"private_receipt_reference"});
     c.first=payload.reference;
     const id=await insert({via:conn});
     return ret({tenantId:tenant,invoiceId:id,number:"SH-"+id,contractId:contract+"-"+(n+1),customerCharged:false,
       periodStart:"2026-0"+(n+1)+"-01",periodEndsAt:"2026-0"+(n+2)+"-01",totalMinor:payload.amountMinor});
   }};
   try{
     await conn.query("begin");
     const result=await previewTerms(c,req.authSession,selection);
     const data=await response(result);
     assert.deepEqual(data.samples.map(x=>x.taxes),[{cgst:17991,sgst:17991},{igst:35982}]);
     assert.equal(data.gstRecords,undefined);
     for(const item of data.samples)for(const key of ["original","supplier"])assert.match(item[key],/^JVBERi0/);
     assert.equal((await conn.query("select * from saas_control.gst_profiles")).rowCount,0);
     assert.equal((await conn.query("select * from saas_control.gst_issues")).rowCount,0);
     assert.equal((await conn.query("select * from saas_control.audit_events")).rowCount,0);
     await assert.rejects(response({...result,rolledBack:false}));
   }finally{await conn.query("rollback");conn.release();}
 });
 await t.test("GST identity checks, Indian state, SAC, credential and scope requirements",async()=>{
   const valid={action:"supplier",details:seller,password:randomUUID(),version:0,confirmed:true,tenantId:tenant};
   assert.equal(gst.parse(valid).details.gstin,seller.gstin);
   assert(gst.validGstin("27AAPFU0939F1ZV","27"));
   for(const change of [{gstin:seller.gstin.slice(0,-1)+"0"},{state:"27"},{sac:"123456"},{rateBps:0},{standard:false},{pin:"abc"},{more:true}]){
     assert.throws(()=>gst.parse({...valid,details:{...seller,...change}}));
   }
   assert.throws(()=>gst.parse({...valid,password:""}));assert.throws(()=>gst.parse({...valid,confirmed:false}));
   assert.throws(()=>gst.parse({...valid,details:{...buyer,gstin:seller.gstin}}));
   await assert.rejects(load(scoped,other),{code:"42501"});
   await assert.rejects(save("supplier",seller,0,scoped),{code:"42501"});
   await assert.rejects(tx(c=>c.query("select * from saas_control.gst_profiles")),{code:"42501"});
   await assert.rejects(insert(),/TASK8_GST_SUPPLIER/);
   assert.equal((await read(await insert({rate:0}))).gst,undefined);
   await assert.rejects(save("supplier",{...seller,state:"27"}),{code:"22023"});
   await save("supplier",seller);
   await assert.rejects(save("supplier",seller),/TASK8_GST_CONFLICT/);
   await assert.rejects(insert(),/TASK8_GST_RECIPIENT/);
   await save("recipient",buyer);
   assert.equal((await load(req,other)).recipient,null);
   await assert.rejects(insert({rate:0}),/TASK8_GST_RATE/);
   assert.equal((await read(invoice)).gst,undefined);
   assert.equal((await read(await insert({sim:true}))).gst,undefined);
   assert.deepEqual((await load()).issued,[]);
 });
 let id;
 await t.test("GST numbering rolls back with preview, splits paise and preserves original fiscal copies",async()=>{
   const c=await db.connect();
   try{await c.query("begin");await insert({via:c});}finally{await c.query("rollback");c.release();}
   id=await insert();
   const first=await read(id);
   assert.equal(first.gst.serial,"SH/2627/000001");
   assert.deepEqual(first.gst.taxes,{cgst:17991,sgst:17991});
   assert.equal(first.total,235882);
   const odd=await read(await insert({net:10006}));
   assert.deepEqual(odd.gst.taxes,{cgst:900,sgst:901});
   await save("recipient",{...buyer,name:"Mumbai Client",mode:"regular",state:"27",pin:"400001",gstin:makeId("27","BBBBB0000B")},1);
   await save("supplier",{...seller,name:"QA Updated"},1);
   assert.deepEqual((await read(id)).gst,first.gst);
   await assert.rejects(db.query("update saas_control.gst_issues set serial='Changed'"),/IMMUTABLE/);
   await assert.rejects(store.founderDocument(req,{tenantId:other,invoiceId:id}),{code:"42501"});
   for(const item of [first,{...first,duplicate:true},gst.preview({}),gst.preview(await load(),{taxBps:1800,taxReviewed:true,currency:"INR",amountMinor:199900,name:"QA",interval:"month"})]){
     const pdf=await render(item);
     assert.equal((pdf.toString("latin1").match(/\/Type \/Page\b/g)||[]).length,1);
   }
   await assert.rejects(render({...first,tax:12}));
 });
 await t.test("interstate IGST, concurrent issue, financial year in IST and UTGST",async()=>{
   const ids=await Promise.all(Array.from({length:4},()=>insert()));
   const rows=await Promise.all(ids.map(read));
   assert.deepEqual(rows.map(r=>r.gst.serial).sort(),[3,4,5,6].map(i=>"SH/2627/00000"+i));
   assert.deepEqual(rows[0].gst.taxes,{igst:35982});
   assert.equal((await read(await insert({at:"2027-03-31T18:29:59Z"}))).gst.serial,"SH/2627/000007");
   assert.equal((await read(await insert({at:"2027-03-31T18:30:00Z"}))).gst.serial,"SH/2728/000001");
   await save("supplier",{...seller,state:"04",gstin:makeId("04","AAAAA0000A"),series:"UT",pin:"160001"},2);
   await save("recipient",{...buyer,state:"04",pin:"160001"},2);
   assert.deepEqual((await read(await insert())).gst.taxes,{cgst:17991,utgst:17991});
   assert.equal((await load()).issued.length,9);
   assert.equal((await db.query("select * from saas_control.audit_events where operation='billing.issue'")).rowCount,9);
 });
 await t.test("existing paid-term procedure issues once, rolls back a mismatch and preserves repeat protection",async()=>{
   const fs=require("node:fs"),path=require("node:path");
   const source=fs.readFileSync(path.join(__dirname,"../supabase/migrations/20261219044821_private_renewal_release.sql"),"utf8");
   const original=source.slice(source.indexOf("create function saas_control.record_private_term("),source.indexOf("do $patch$"));
   await db.query([
     "create table public.hotel_staff_access as select tenant_id,property_id,verified_owner_id id,'owner'::text role,true is_active from saas_control.tenant_lifecycle",
     "grant select on public.hotel_staff_access to saas_control_owner",
     "set role saas_control_owner",
     "alter table saas_control.invoices add column period_key text, alter created_at set default now()",
     "create unique index receipt_test_ref on saas_control.invoices((snapshot->>'receiptDigest')) where snapshot->>'documentMode'='private_offline'",
     "alter table saas_control.subscriptions add column updated_at timestamptz,add column trial_ends_at timestamptz,add column cancelled_at timestamptz",
     "alter table saas_control.tenant_lifecycle add column recovery_owner bigint,add column updated_at timestamptz,add column revision int default 1,add column release_reviewed boolean",
     "alter table saas_control.contracts add column starts_at timestamptz,add column ends_at timestamptz,add column created_by bigint,alter id set default gen_random_uuid()",
     "alter table saas_control.plan_versions add column retired_at timestamptz,add column grace_days int default 3,add column billing_interval text default 'month',add column limits jsonb,add column capabilities jsonb",
     "update saas_control.plan_versions set capabilities=jsonb_build_object('pos',true,'pms',true)",
     "create function saas_control.usage(uuid) returns jsonb language sql as $$select '{}'::jsonb$$",
     "create function saas_control.fail(text) returns void language plpgsql as $$begin raise exception '%',$1;end$$",
     "create function saas_control.shape(jsonb,text[]) returns void language plpgsql as $$begin return; end$$",
     "create function saas_control.plan_projection(p saas_control.plan_versions) returns jsonb language sql as $$select jsonb_build_object('name','QA','taxBps',p.tax_bps,'taxReviewed',p.tax_reviewed,'interval',p.billing_interval)$$",
     original,"reset role"
   ].join(";\n"));
   const plan=(await db.query("select id from saas_control.plan_versions")).rows[0].id;
   const payment={mode:"offline",tenantId:tenant,contractId:contract,planVersionId:plan,amountMinor:141600,confirmed:true,
     reason:"Isolated QA example",reference:randomUUID(),method:"bank"};
   async function record(d){
     const c=await db.connect();
     try{
       await c.query("begin;set local role saas_control_owner");
       const result=(await c.query("select saas_control.record_private_term($1,1,$2) res",[tenant,d])).rows[0].res;
       await c.query("commit");
       return result;
     }catch(e){await c.query("rollback");throw e;}
     finally{c.release();}
   }
   await db.query("update saas_control.plan_versions set tax_bps=1200");
   await assert.rejects(record({...payment,amountMinor:134400}),/GST_RATE/);
   await db.query("update saas_control.plan_versions set tax_bps=1800");
   const first=await record(payment);
   assert.equal(first.totalMinor,141600);
   const copy=await read(first.invoiceId);
   assert.deepEqual(copy.gst.taxes,{cgst:10800,utgst:10800});
   await assert.rejects(record({...payment,contractId:first.contractId}),{code:"23505"});
   const next=await record({...payment,contractId:first.contractId,reference:randomUUID()});
   assert.equal(next.periodStart,first.periodEndsAt);
   assert.equal((await load()).issued.length,11);
 });
 return id;
};
