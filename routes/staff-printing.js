"use strict";
const express=require("express");
const {rateLimit}=require("express-rate-limit");
const {randomBytes}=require("node:crypto");
const {z}=require("zod");
const {requireStaffAuth}=require("../middleware/require-staff-auth");
const {requireHotelFeature,resolveStaffHotelSlug}=require("../middleware/require-hotel-feature");
const {context,failure}=require("./staff-cashier");
const {scope,check}=require("../utils/pos-cashier");
const {withTenantTransaction}=require("../utils/tenant-database");
const {receipt,digest}=require("../utils/thermal-slips");
const {dispatch,example,enqueue,one,printer}=require("../utils/thermal-queue");

const name=z.string().max(180).regex(/^[^\x00-\x1f\x7f]*$/);
const width=z.union([z.literal(58),z.literal(80)]);
const sources=z.enum(["staff","qr","website","room_service"]);
const setup=z.object({kitchen:name,counter:name,kitchenWidth:width,counterWidth:width,
  sources:z.array(sources).max(4)}).strict();
const version=z.number().int().nonnegative();
const route=z.enum(["kitchen","counter"]);
const admin=z.discriminatedUnion("action",[
 z.object({action:z.literal("pair"),version}).strict(),
 z.object({action:z.literal("revoke"),version}).strict(),
 z.object({action:z.literal("save"),version,settings:setup}).strict(),
 z.object({action:z.literal("test"),version,route}).strict(),
 z.object({action:z.literal("retry"),version,id:z.string().uuid(),attempts:version,checked:z.literal(true)}).strict(),
 z.object({action:z.literal("dismiss"),version,id:z.string().uuid()}).strict()
]);
const order=z.string().regex(/^[1-9]\d{0,17}$/);
const request=z.object({order,round:z.number().int().min(1).max(100000),preview:z.boolean()}).strict();
const poll=z.object({printers:z.array(z.object({name:name.min(1),ready:z.boolean()}).strict()).max(64),
  report:z.object({id:z.string().uuid(),attempt:z.string().uuid(),state:z.enum(["spooled","failed","uncertain"])}).strict().optional()}).strict();
function validate(schema,data){
  const r=schema.safeParse(data);
  check(r.success,"Check the printer settings and try again.",400);
  return r.data;
}
const secret=keys=>keys.join(".")+"."+randomBytes(32).toString("hex");
async function read(db,keys,lock=true){
  return (await db.query(`select *,device_hash is not null and expires_at>now() paired,
    last_seen>now()-interval '30 seconds' online from public.thermal_stations
    where ${scope} ${lock?"for update":""}`,keys)).rows[0];
}
async function status(db,c) {
  const s=await read(db,c.keys,false);
  if(!s)return {version:0,paired:false};
  const jobs=c.owner?(await db.query(`select id,kind,ticket,route,state,attempts,created_at from public.thermal_jobs
    where ${scope} order by (state in ('failed','uncertain','waiting','sent')) desc,serial_no desc limit 40`,c.keys)).rows:undefined;
  const online=!!(s.paired&&s.online);
  return {version:s.version,paired:s.paired,online,mapped:!!s.settings.kitchen,
    counter:!!s.settings.counter,ready:online&&printer(s,"kitchen"),width:s.settings.kitchenWidth||80,
    ...(c.owner?{printers:s.printers,settings:s.settings,jobs,expires:s.expires_at}:{})};
}
async function manage(db,c,body){
  check(c.owner,"Owner access required.",403);
  const v=validate(admin,body),keys=c.keys;
  if(v.action==="pair")await db.query(`insert into public.thermal_stations(tenant_id,property_id,hotel_slug,owner_id,version)
    values($1,$2,$3,$4,0) on conflict do nothing`,[...keys,c.actor]);
  const s=await read(db,keys);
  check(s && s.version===v.version,"Printer setup changed. Reopen Printers.");
  if(v.action==="pair"||v.action==="revoke"){
    const code=v.action==="pair"?secret(keys):null;
    await db.query(`update public.thermal_stations set version=version+1,owner_id=$4,pairing_hash=$5,
      pairing_until=now()+interval '5 minutes',device_hash=null,expires_at=null,last_seen=null,settings='{}',
      enabled_since=null,printers='[]' where ${scope}`,[...keys,c.actor,code?digest(code):null]);
    await db.query(`update public.thermal_jobs set state='skipped',updated_at=now()
      where ${scope} and state in ('waiting','sent','uncertain','failed')`,keys);
    return {code};
  }
  check(s.paired,"Pair this property with a Windows station first.");
  if(v.action==="save"){
    const p=v.settings;
    for(const r of ["kitchen","counter"])check(!p[r]||s.printers.some(x=>x.name===p[r]),"Select an installed printer.");
    check(!p.sources.length || p.kitchen,"Select a kitchen printer first.");
    const same=JSON.stringify(p.sources)===JSON.stringify(s.settings.sources);
    await db.query(`update public.thermal_stations set settings=$4,version=version+1,
      enabled_since=case when $5 then coalesce(enabled_since,now()) else now() end where ${scope}`,
      [...keys,p,same]);
    await db.query(`update public.thermal_jobs set state='skipped',updated_at=now()
      where ${scope} and state='waiting' and (route=any($4::text[]) or ($5 and actor_id is null))`,
      [...keys,["kitchen","counter"].filter(k=>p[k]!==s.settings[k]),!same]);
    return {};
  }
  if(v.action==="test"){
    check(s.online && printer(s,v.route),"Check the mapped printer and station connection.");
    return enqueue(db,keys,example(v.route),c.actor);
  }
  if(v.action==="dismiss"){
    const x=await db.query(`update public.thermal_jobs set state='skipped',updated_at=now(),retry_by=$5
      where ${scope} and id=$4 and state in ('waiting','failed','uncertain')`,[...keys,v.id,c.actor]);
    check(x.rowCount,"Refresh this queue first.");
    return {};
  }
  const original=(await db.query(`select * from public.thermal_jobs where ${scope} and id=$4`,[...keys,v.id])).rows[0];
  check(original && s.online && printer(s,original.route),"Check the printer and the latest queue first.");
  const updated=await db.query(`update public.thermal_jobs j set state='waiting',attempt=null,updated_at=now(),retry_by=$6,retry_at=now()
    where ${scope} and id=$4 and attempts=$5 and state in ('failed','uncertain')
    and not exists(select from public.thermal_jobs n where n.tenant_id=j.tenant_id and n.property_id=j.property_id
      and n.hotel_slug=j.hotel_slug and n.ticket=j.ticket and n.serial_no>j.serial_no)`,[...keys,v.id,v.attempts,c.actor]);
  check(updated.rowCount,"Ticket already handled or replaced. Refresh the queue.");
  return {};
}
async function printKot(db,c,body){
  const v=validate(request,body);
  const s=await read(db,c.keys);
  const {job,prev,row}=await one(db,c.keys,v.order,v.round);
  if(v.preview)return {lines:job.slip.lines,width:s?.settings.kitchenWidth||80,mapped:!!(s?.paired&&s.settings.kitchen),
    copy:!!prev || row.offline || row.stage==="served" || row.status==="completed"};
  check(s?.paired && s.settings.kitchen,"No kitchen station. Open Print KOT for browser printing.");
  check(!row.offline && row.stage!=="served" && (row.seq>1 || row.status!=="completed"),
    "Use the labelled browser copy for completed or offline tickets.");
  return enqueue(db,c.keys,job,c.actor,prev);
}
async function counter(db,c,body){
  check(c.owner||c.rights.includes("bill"),"Billing access required.",403);
  const v=validate(z.object({order}).strict(),body),s=await read(db,c.keys);
  check(s?.paired && s.settings.counter,"Set up the counter printer first.");
  const row=(await db.query(`select id,order_id,snapshot_json,issued_at from public.food_order_bill_snapshots
    where ${scope} and order_id=$4 order by id desc limit 1`,[...c.keys,v.order])).rows[0];
  const job=receipt(row);
  const prev=(await db.query(`select id,state,fingerprint from public.thermal_jobs
    where ${scope} and ticket=$4 order by serial_no desc limit 1`,[...c.keys,job.ticket])).rows[0];
  return enqueue(db,c.keys,job,c.actor,prev);
}
function buildPrinting({auth=requireStaffAuth,food=requireHotelFeature("food",{resolveHotelSlug:resolveStaffHotelSlug}),
  transaction=withTenantTransaction}={}){
  const router=express.Router();
  const handler=fn=>async(req,res)=>{
    try{
      const c=context(req);
      const data=await transaction(c.scope,db=>fn(db,c,req.body),{readOnly:req.method==="GET"});
      res.json({success:true,...data});
    }catch(e){failure(res,e);}
  };
  router.get("/orders",auth,food,handler(status));
  router.get("/board",auth,food,handler(status));
  router.post("/orders",auth,food,handler(printKot));
  router.post("/board",auth,food,handler(printKot));
  router.post("/settings",auth,food,handler(manage));
  router.post("/counter",auth,food,handler(counter));
  return router;
}

// High-entropy per-property, revocable station credentials are never staff tokens.
// Pairing consumes a single five-minute code. A station can only poll and acknowledge.
async function device(db,keys,token,body) {
  const fresh=body?.pair===true;
  const auth=fresh?"pairing_hash=$4 and pairing_until>now()":"device_hash=$4 and expires_at>now()";
  const s=(await db.query(`select * from public.thermal_stations where ${scope} and ${auth} for update`,[...keys,digest(token)])).rows[0];
  check(s,"Station pairing expired or disconnected.",401);
  // The scoped SaaS predicate checks active hotels OR current private staff eligibility.
  const granted=(await db.query(`select saas_control.thermal_access() and exists(
      select from public.hotel_staff_access where ${scope} and role='owner' and is_active and id=$4)
    and exists(select from public.hotels where tenant_id=$1 and id=$2 and slug=$3)
    and not exists(select from public.hotel_feature_settings where ${scope} and enable_food_module=false) as ok`,[...keys,s.owner_id])).rows[0];
  check(granted?.ok,"Station access paused.",403);
  if(fresh){
    const next=secret(keys);
    await db.query(`update public.thermal_stations set device_hash=$4,pairing_hash=null,pairing_until=null,
      expires_at=now()+interval '90 days',version=version+1 where ${scope}`,[...keys,digest(next)]);
    return {token:next};
  }
  const v=validate(poll,body);
  const names=JSON.stringify(v.printers);
  if(!s.last_seen || Date.now()-new Date(s.last_seen).getTime()>10000 ||
    !samePrinters(s.printers,v.printers)){
    await db.query(`update public.thermal_stations set last_seen=now(),printers=$4 where ${scope}`,[...keys,names]);
  }
  s.printers=v.printers;
  return dispatch(db,keys,s,v.report);
}
function samePrinters(a,b){return a.length===b.length && a.every((p,i)=>p.name===b[i].name && p.ready===b[i].ready);}
function stationRouter(transaction=withTenantTransaction){
  const router=express.Router();
  router.post("/poll",rateLimit({windowMs:60000,limit:180,standardHeaders:true,legacyHeaders:false}),async(req,res)=>{
    try{
      const match=/^Station (([0-9a-f-]{36})\.([1-9]\d{0,17})\.([a-z0-9-]{1,120})\.[0-9a-f]{64})$/.exec(req.headers.authorization||"");
      check(match && z.string().uuid().safeParse(match[2]).success,"Pair this station first.",401);
      const [,token,tenantId,propertyId,slug]=match;
      const data=await transaction({tenantId,propertyId},db=>device(db,[tenantId,propertyId,slug],token,req.body));
      return res.json({success:true,...data});
    }catch(e){return failure(res,e);}
  });
  return router;
}
module.exports={buildPrinting,stationRouter,manage,printKot,counter,status,device};
