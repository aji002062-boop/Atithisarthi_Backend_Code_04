"use strict";
const express=require("express");
const {rateLimit}=require("express-rate-limit");
const bcrypt=require("bcryptjs");
const {z}=require("zod");
const {context,failure}=require("./staff-cashier");
const {requireStaffAuth}=require("../middleware/require-staff-auth");
const {withTenantTransaction}=require("../utils/tenant-database");
const {fetchHotelFeatureConfig}=require("../utils/hotel-feature-settings");
const {supabase}=require("../utils/supabase");
const {projectFeatures}=require("../saas/entitlements");
const {check,scope,lock,hash,minor,parse,zone}=require("../utils/pos-cashier");
const pay=require("../utils/staff-payroll");
const approvals=require("../utils/staff-approvals");
const digest=require("../utils/staff-digest");
const flag=z.boolean();
const policy={cancel:flag,discount:flag,limit:minor,complimentary:flag,expense:flag,summary:flag,
  time:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),email:flag,whatsapp:flag,version:pay.ref.nullable()};
const schema=pay.schema({request:{request:approvals.request},decide:approvals.decision,
  policy:{...policy,emailTo:z.string().nullable(),whatsappTo:z.string().nullable(),currentPin:z.string().min(4).max(80)}});
async function savePolicy(db,c,p,v) {
  check(c.owner,"Owner only.",403);
  const {rows:[owner]}=await db.query(`select pin_hash from public.hotel_staff_access where ${scope}
    and id=$4 and role='owner' and is_active for update`,[...c.keys,c.actor]);
  check(owner&&await bcrypt.compare(v.currentPin,owner.pin_hash),"Verify your owner PIN.",403);
  check(v.version===p.version,"Rules have changed. Refresh before saving.");
  check(!v.summary||c.types.length,"This plan has no eligible reports.",403);
  check(c.pos||!(v.discount||v.complimentary||v.cancel),"Restaurant module required.",403);
  check(v.summary||!(v.email||v.whatsapp),"Enable automatic summaries first.",400);
  const {version,id,action,currentPin,emailTo,whatsappTo,...details}=v;
  const ch=digest.publicChannels(await digest.contacts(db,c));
  for(const key of ["email","whatsapp"])if(v[key]){
    check(ch[key]&&ch[key]===v[key+"To"],"Verify the delivery address again.");
    details[key+"Hash"]=hash(ch[key]);
  }
  await digest.schedule(db,c,details);
  return {details};
}
async function write(db,c,input) {
  const v=parse(schema,input);
  await lock(db,c.keys);
  const fingerprint=hash([c.actor,{...v,currentPin:undefined}]);
  const prior=(await db.query(`select fingerprint from public.staff_day_log where ${scope} and id=$4`,[...c.keys,v.id])).rows[0];
  if(prior){
    check(prior.fingerprint===fingerprint,"Reference already used.");
    return {replay:true};
  }
  const today=pay.calendar();
  let result;
  if(["policy","request","decide"].includes(v.action)) {
    const p=await approvals.settings(db,c);
    result=await ({policy:savePolicy,request:approvals.submit,decide:approvals.decide})[v.action](db,c,p,v);
  } else result=await pay.attendance(db,c,v,today);
  const staff=v.action==="policy"?"0":v.staff||c.actor;
  await db.query(`insert into public.staff_day_log
    (tenant_id,property_id,hotel_slug,id,actor,staff,action,business_date,details,fingerprint)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [...c.keys,v.id,c.actor,staff,result.action||v.action,result.date||today,result.details,fingerprint]);
  return {automatic:result.details.automatic};
}
async function read(db,c,query) {
  const today=pay.calendar();
  const result={today,owner:c.owner,zone:zone(),pos:c.pos,reports:!!c.types.length};
  if(query.tab==="pay") {
    const people=await pay.directory(db,c);
    const staff=query.staff||people[0]?.id;
    if(!staff)return {...result,people};
    check(people.some(r=>r.id===staff),"Staff member unavailable.",403);
    return {...result,people,staff,pay:await pay.payroll(db,c,staff,query.month||today.slice(0,7))};
  }
  if(query.tab==="summary") {
    check(c.owner&&c.types.length,"Owner reports only.",403);
    const history=(await db.query(`select report,delivery,created from public.staff_digest where ${scope}
      and ($4::boolean or report->>'food' is null) and ($5::boolean or report->>'rooms' is null)
      order by business_date desc limit 31`,[...c.keys,c.food,c.rooms])).rows;
    return {...result,history,preview:await digest.report(db,c,today)};
  }
  const p=await approvals.settings(db,c);
  if(query.tab==="rules"){
    check(c.owner,"Owner only.",403);
    const channels=digest.publicChannels(await digest.contacts(db,c));
    return {...result,channels,policy:Object.fromEntries(Object.keys(policy).map(key=>[key,p[key]]))};
  }
  return {...result,kinds:approvals.kinds(c,p),limit:p.discount&&c.rights.includes("bill")?p.limit:0,
    queue:await approvals.queue(db,c)};
}
async function badge(db,c) {
  const {rows:[row]}=await db.query(`select count(*) filter(where decision is null)::int as pending,
    max(reviewed) as last from public.staff_approvals where ${scope} and ($4 or staff=$5)`,[...c.keys,c.owner,c.actor]);
  return row;
}
async function guardCancellation(req,res) {
  if(req.staffRole==="owner")return true;
  try {
    const c=context(req);
    check(c.rights.includes("cancel"),"Cancel access required.",403);
    const p=await withTenantTransaction(c.scope,db=>approvals.settings(db,c),{readOnly:true});
    check(!p.cancel,"Owner approval required. Open Workday → Approvals and request cancellation for this order.",403);
    return true;
  }catch(e){failure(res,e);return false;}
}
function buildWorkdayRouter({auth=requireStaffAuth,transaction=withTenantTransaction,
  features=slug=>fetchHotelFeatureConfig(supabase,slug)}={}) {
  const router=express.Router();
  async function handle(req,res){
    res.set("Cache-Control","private, no-store");
    try {
      const c=context(req);
      const poll=req.method==="GET"&&req.query.tab==="badge";
      if(!poll)digest.modules(c,projectFeatures(await features(c.keys[2]),req.staffPlan));
      const data=await transaction(c.scope,db=>poll?badge(db,c):req.method==="GET"?
        read(db,c,req.query):write(db,c,req.body),{readOnly:req.method==="GET"});
      res.json({success:true,...data});
    }catch(e){failure(res,e);}
    finally{if(req.body?.currentPin)req.body.currentPin="";}
  }
  router.get("/",auth,handle);
  router.post("/",auth,rateLimit({windowMs:600000,limit:6,skip:r=>r.body?.action!=="policy",
    keyGenerator:r=>String(r.authPrincipal?.principal_id),message:{success:false,message:"Try again in ten minutes."}}),handle);
  return router;
}
module.exports={buildWorkdayRouter,guardCancellation,read,write,badge};
