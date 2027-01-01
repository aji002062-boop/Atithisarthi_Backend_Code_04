"use strict";
const {z}=require("zod");
const {scope,lock,zone,hash,check}=require("./pos-cashier");
const {addCalendarDays,getZonedDayStart}=require("./staff-order-trend");
const {calendar}=require("./staff-payroll");
const {settings}=require("./staff-approvals");
const {day}=require("./property-day-close");
const {books}=require("./operations-books");

function modules(c,f) {
  c.pos=!!f.canUseFood;
  c.food=c.pos&&!!f.canUseFoodReports;
  c.rooms=!!(f.canUseRooms&&f.canUseRoomReports);
  c.types=[c.food&&"food",c.rooms&&"rooms",c.food&&c.rooms&&f.canUseCombinedReports&&"combined"].filter(Boolean);
  return c;
}
async function report(db,c,date) {
  check(c.owner&&c.types.length,"Owner report access required.",403);
  const type=c.types.at(-1);
  const {view}=await books(db,c,{from:date,to:date});
  const {pnl}=view;
  const daily=[];
  for(const t of type==="combined"?[type]:c.types)daily.push(await day(db,c,{type:t,date},false));
  const summary=daily[0],room=daily.at(-1).result.stay;
  const cancelled=c.food?Number((await db.query(`select count(*) n from public.orders where ${scope}
    and status='cancelled' and created_at >= $4 and created_at < $5
    and ((payment_gateway is null and gateway_order_id is null) or left(payment_metadata->>'keyId',9)='rzp_live_')`,
    [...c.keys,getZonedDayStart(date,zone()),getZonedDayStart(addCalendarDays(date,1),zone())])).rows[0].n):null;
  const cash=daily.map(d=>d.stale?null:d.history.find(h=>h.stage==="daily")?.details.diff?.cash);
  return {date,food:c.food?pnl.food:null,rooms:c.rooms?pnl.rooms:null,services:c.rooms?pnl.services:null,
    sales:pnl.food+pnl.rooms+pnl.services,expenses:pnl.expenses,refunds:pnl.refunds,profit:pnl.net,
    incomplete:!!(pnl.uncosted||pnl.missing||view.negative),excluded:pnl.excluded,
    receipts:daily.reduce((s,d)=>s+d.result.total,0),cash:difference(cash),
    unpaid:c.food?summary.result.unpaid:null,unverified:summary.result.unverified||0,cancelled,
    occupied:room?.occupied,capacity:room?.rooms,inHouseDue:room?.inHouseDue,
    low:c.food?view.stock.filter(i=>i.onHand<=i.low).map(i=>i.name):null};
}
function difference(values){return values.every(Number.isSafeInteger)?values.reduce((a,b)=>a+b,0):null;}
async function contacts(db,c,env=require("../config/env").env,meta=process.env) {
  // Never fall back to a platform address, or follow a subsequent change of recipient.
  const {rows:[entry]}=await db.query(`select owner_email as email from public.hotel_notification_settings where ${scope}`,c.keys);
  const {rows:[hotel]}=await db.query(`select owner_whatsapp_number as phone from public.hotel_profiles where ${scope}`,c.keys);
  const email=String(entry?.email||"").trim(),digits=String(hotel?.phone||"").replace(/[ +()-]/g,"");
  const whatsapp=digits.length===10?"91"+digits:digits;
  const emailReady=!!(env.notificationDeliveryEnabled&&env.notificationDeliveryChannel==="email"&&env.notificationEmailFrom&&
    env.notificationSmtpHost&&env.notificationSmtpUser&&env.notificationSmtpPass&&z.string().email().safeParse(email).success);
  const whatsappReady=!!(meta.DIGEST_WA_TOKEN&&/^\d+$/.test(meta.DIGEST_WA_PHONE_ID||"")&&
    /^v\d+\.\d+$/.test(meta.DIGEST_WA_VERSION||"")&&/^[a-z0-9_]+$/.test(meta.DIGEST_WA_TEMPLATE||"")&&/^[1-9]\d{7,14}$/.test(whatsapp));
  return {email,whatsapp,emailReady,whatsappReady};
}
function publicChannels(ch) {
  return {email:ch.emailReady?ch.email:null,whatsapp:ch.whatsappReady?ch.whatsapp:null};
}
async function schedule(db,c,p) {
  if(!p.summary)return db.query(`delete from public.staff_digest_schedule where ${scope}`,c.keys);
  await db.query(`insert into public.staff_digest_schedule (tenant_id,property_id,hotel_slug,due_at)
    values($1,$2,$3,(timezone($4,now())::date+$5::time) at time zone $4)
    on conflict(tenant_id,property_id) do update set due_at=excluded.due_at`,[...c.keys,zone(),p.time]);
}
function message(slug,r) {
  const rupees=n=>n==null?"pending":"INR "+(n/100).toFixed(2);
  return [slug,r.date,"Sales before tax "+rupees(r.sales),"Expenses "+rupees(r.expenses),
    "Estimated operating profit "+rupees(r.profit)+(r.incomplete?" (incomplete costs)":""),
    "Net receipts "+rupees(r.receipts),"Cash difference "+rupees(r.cash),
    r.food!=null?"Food outstanding "+rupees(r.unpaid)+" incl. unverified "+rupees(r.unverified)+
      ", cancellations "+r.cancelled+", low stock "+r.low.length:"",
    r.rooms!=null?"Occupied "+r.occupied+"/"+r.capacity+", in-house due "+rupees(r.inHouseDue):""
  ].filter(Boolean).join(" | ");
}
async function send(channel,to,text) {
  if(channel==="email"){
    const {env}=require("../config/env");
    return require("./bounded-notification-smtp").sendBoundedNotificationSmtp({
      transportOptions:{host:env.notificationSmtpHost,port:Number(env.notificationSmtpPort||587),secure:!!env.notificationSmtpSecure,
        auth:{user:env.notificationSmtpUser,pass:env.notificationSmtpPass}},
      mail:{disableFileAccess:true,disableUrlAccess:true,from:env.notificationEmailFrom,to,
        subject:"ServeHotels daily business summary",text},signal:AbortSignal.timeout(30000),timeoutMs:30000});
  }
  const e=process.env;
  const result=await fetch("https://graph.facebook.com/"+e.DIGEST_WA_VERSION+"/"+e.DIGEST_WA_PHONE_ID+"/messages",{
    method:"POST",redirect:"error",signal:AbortSignal.timeout(20000),
    headers:{"Content-Type":"application/json",Authorization:"Bearer "+e.DIGEST_WA_TOKEN},
    body:JSON.stringify({messaging_product:"whatsapp",to,type:"template",template:{
      name:e.DIGEST_WA_TEMPLATE,language:{code:e.DIGEST_WA_LANGUAGE||"en"},
      components:[{type:"body",parameters:[{type:"text",text}]}]}})});
  if(!result.ok||!(await result.json()).messages?.[0]?.id)throw Error("Provider response unknown");
}
async function claim(db,c) {
  await lock(db,c.keys);
  const {rows}=await db.query(`select due_at,saas_control.staff_digest_access() as caps from public.staff_digest_schedule
    where ${scope} and due_at<=clock_timestamp() for update`,c.keys);
  if(!rows.length)return;
  const p=await settings(db,c);
  const active=(await db.query(`select id from public.hotel_staff_access where ${scope} and role='owner'
    and is_active and id=$4`,[...c.keys,p.owner])).rowCount;
  if(!p.summary||!active||!rows[0].caps||!c.types.length||
    (c.food&&!rows[0].caps.food)||(c.rooms&&!rows[0].caps.rooms)){
    await db.query(`update public.staff_digest_schedule set due_at=now()+interval '6 hours' where ${scope}`,c.keys);
    return;
  }
  const date=addCalendarDays(calendar(rows[0].due_at),-1);
  const r=await report(db,c,date);
  const channels=["email","whatsapp"].filter(key=>p[key]);
  // Private demos can rehearse scheduled reporting, never external distribution.
  const internal=rows[0].caps.private===true;
  const delivery=Object.fromEntries(channels.map(k=>[k,internal?"Private dashboard only":"Pending"]));
  const saved=await db.query(`insert into public.staff_digest(tenant_id,property_id,hotel_slug,business_date,report,delivery)
    values($1,$2,$3,$4,$5,$6) on conflict do nothing`,[...c.keys,date,r,delivery]);
  await db.query(`update public.staff_digest_schedule set due_at=((timezone($4,due_at)::date+1)+$5::time)
    at time zone $4 where ${scope}`,[...c.keys,zone(),p.time]);
  if(saved.rowCount)return {r,channels:internal?[]:channels,version:p.version};
}
// A unique, committed daily claim precedes provider I/O. Never replay an ambiguous send.
async function deliver(c,job,transaction,provider=send,readContacts=contacts) {
  for(const key of job.channels) {
    const to=await transaction(c.scope,async db=>{
      const p=await settings(db,c),ch=await readContacts(db,c);
      return p.version===job.version&&p[key]&&ch[key+"Ready"]&&p[key+"Hash"]===hash(ch[key])?ch[key]:null;
    });
    let status="Blocked";
    if(to) {
      try {await provider(key,to,message(c.keys[2],job.r));status="Accepted";}
      catch {status="Check provider";}
    }
    await transaction(c.scope,db=>db.query(`update public.staff_digest set delivery=delivery||jsonb_build_object($5::text,$6::text)
      where ${scope} and business_date=$4`,[...c.keys,job.r.date,key,status]));
  }
}
let timer,running=false;
async function tick(){
  if(running)return;
  running=true;
  try {
    const {supabase}=require("./supabase");
    const {withTenantTransaction}=require("./tenant-database");
    const {fetchHotelFeatureConfig}=require("./hotel-feature-settings");
    const {data,error}=await supabase.from("staff_digest_schedule").select("tenant_id,property_id,hotel_slug")
      .lte("due_at",new Date().toISOString()).order("due_at").limit(30);
    if(error)throw error;
    for(const row of data){
      const {tenant_id:tenantId,property_id:propertyId,hotel_slug:propertySlug}=row;
      const scope={tenantId,propertyId,propertySlug};
      try {
        const c=modules({scope,owner:true,keys:[tenantId,propertyId,propertySlug]},
          await fetchHotelFeatureConfig(supabase,propertySlug));
        const job=await withTenantTransaction(scope,db=>claim(db,c));
        if(job)await deliver(c,job,withTenantTransaction);
      } catch {console.error("Daily summary unavailable for property",propertyId);}
    }
  } catch {console.error("Daily summary queue unavailable");}
  finally {running=false;}
}
function start(){if(!timer&&process.env.NODE_ENV!=="test"){timer=setInterval(tick,60000);timer.unref();}}
function stop(){clearInterval(timer);timer=null;}
module.exports={start,stop,modules,report,schedule,contacts,publicChannels,claim,deliver,message};
