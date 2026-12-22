"use strict";
const express=require("express");
const multer=require("multer");
const {z}=require("zod");
const {getTenantRequestScope}=require("../utils/tenant-request-context");
const {withTenantTransaction}=require("../utils/tenant-database");
const {invalidateCachedPublicRoutePrefix}=require("../utils/public-route-cache");
const {upload}=require("./staff-catalogue");
const {days}=require("../utils/business-hours");

const text=max=>z.string().trim().max(max).regex(/^[^<>\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*$/);
const phone=z.string().trim().regex(/^(?:\+?[1-9]\d{6,14})?$/);
const link=hosts=>text(1000).refine(s=>{
  if(!s)return true;
  try{
    const url=new URL(s);
    return /^https:\/\//.test(s)&&!url.username&&!url.password&&!url.port&&!/[\s'"\\]/.test(s)
      &&hosts.includes(url.hostname)&&(!url.hostname.endsWith("google.com")&&!url.hostname.endsWith("google.co.in")||
        url.hostname.startsWith("maps.")||/^\/maps(?:\/|$)/.test(url.pathname));
  }catch{return false;}
});
const time=z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const money=z.number().finite().min(0).max(100000).refine(v=>Math.abs(Math.round(v*100)-v*100)<0.000001);
const flag=z.boolean(),clock={open:time,close:time};
const colors=["primary","primaryLight","primaryDark","background","backgroundAlt","text","textMuted"];
const definitions={
  profile:{
    name:["hotel_name",text(120).min(2)],description:["footer.description",text(1200)],
    address:["contact.address",text(320)],city:["location.city",text(100)],state:["location.state",text(100)],
    map:["location.mapLink",link(["maps.app.goo.gl","maps.google.com","google.com","www.google.com","www.google.co.in"])],
    phone:["contact.phone",phone],whatsapp:["owner_whatsapp_number",phone],
    email:["contact.email",z.union([z.literal(""),z.string().trim().email().max(254)])],
    facebook:["social.facebook",link(["facebook.com","www.facebook.com"])],
    instagram:["social.instagram",link(["instagram.com","www.instagram.com"])],
    youtube:["social.youtube",link(["youtube.com","www.youtube.com","youtu.be"])],
    logo:["branding.logoUrl",z.literal("")]
  },
  hours:{
    zone:["theme.business.hours.zone",text(60).refine(v=>{
      try{return v.includes("/")&&!!new Intl.DateTimeFormat("en",{timeZone:v});}catch{return false;}
    }),"Asia/Kolkata"],
    closed:["theme.business.hours.closed",flag,false],
    week:["theme.business.hours.week",z.array(z.object({...clock,closed:flag}).strict()).length(7),
      days.map(()=>({open:"00:00",close:"00:00",closed:false}))]
  },
  hotel:{
    checkIn:["reservation.checkInTime",time],checkOut:["reservation.checkOutTime",time],
    policies:["reservation.hotelPolicies",text(3000)],cancellation:["reservation.cancellationPolicy",text(2000)],
    instructions:["reservation.guestInstructions",text(2000)],contact:["reservation.hotelPhone",phone]
  },
  restaurant:{
    ...Object.fromEntries(["water","clean","help","tissue","fork","bill","delay","change","cancel","payment","complaint"]
      .map(k=>["service_"+k,["theme.business.restaurant.guestService."+k,flag,true]])),
    open:["theme.business.restaurant.open",time,"00:00"],close:["theme.business.restaurant.close",time,"00:00"],
    accepting:["theme.business.restaurant.accepting",flag,true],contact:["theme.business.restaurant.phone",phone],
    minimum:["theme.business.restaurant.minimum",money,0],delivery:["theme.business.restaurant.delivery",flag,true],
    charge:["theme.payment.deliveryCharge",money,0],
    areas:["theme.business.restaurant.areas",z.array(z.string().regex(/^[1-9]\d{5}$/)).max(100).refine(v=>new Set(v).size===v.length),[]]
  },
  website:{
    banner:["hero.backgroundImageUrl",z.literal("")],headline:["hero.titleLine1",text(160)],
    tagline:["tagline",text(160)],brand:["branding.logoTextPrimary",text(120)],
    layout:["theme.hero.layoutVariant",z.enum(["default","split","stacked"]),"default"],
    font:["theme.typography.preset",z.enum(["default","system"]),"default"],
    container:["theme.layout.containerPreset",z.enum(["default","compact","wide"]),"default"],
    buttons:["theme.buttons.preset",z.enum(["default","solid","crisp"]),"default"],
    ...Object.fromEntries(colors.map(k=>[k,["theme.colors."+k,z.string().regex(/^#[0-9a-f]{6}$/i)]]))
  }
};
const models=Object.fromEntries(Object.entries(definitions).map(([section,fields])=>[section,
  z.object(Object.fromEntries(Object.entries(fields).map(([key,[,schema]])=>[key,schema]))).partial().strict()]));
const envelope=z.object({section:z.enum(Object.keys(models)),stamp:z.string().min(1).max(80),changes:z.record(z.string(),z.unknown())}).strict();
function present(row,access){
  const data={};
  for(const [section,fields] of Object.entries(definitions)){
    if(!access[section])continue;
    data[section]={};
    for(const [key,[path,,fallback=""]] of Object.entries(fields)){
      data[section][key]=path.split(".").reduce((obj,k)=>obj?.[k],row)??fallback;
    }
  }
  if(data.profile&&!data.profile.address)data.profile.address=row.location?.address||"";
  // Older homepages keep the headline alongside the nested hero statistics.
  if(data.website&&!data.website.headline&&typeof row.hero?.stats?.titleLine1==="string")
    data.website.headline=row.hero.stats.titleLine1;
  if(data.restaurant)data.restaurant.channelEnabled=row.channel===true;
  const billing={};
  if(access.food)billing.foodGST=row.gst_percent;
  if(access.rooms)billing.roomGST=row.tax;
  return {access,data,billing,stamp:row.stamp};
}
function apply(row,section,changes){
  const updates={};
  function set(path,value){
    const [column,...keys]=path.split(".");
    if(!keys.length){updates[column]=value;return;}
    let obj=updates[column]??={...row[column]};
    for(const k of keys.slice(0,-1))obj=obj[k]={...obj[k]};
    obj[keys.at(-1)]=value;
  }
  for(const [k,value] of Object.entries(changes))set(definitions[section][k][0],value);
  if(section==="website"&&Object.hasOwn(changes,"headline")&&row.hero?.stats&&
    !Array.isArray(row.hero.stats)&&Object.hasOwn(row.hero.stats,"titleLine1"))
    set("hero.stats.titleLine1",changes.headline);
  if(section==="profile"&&Object.hasOwn(changes,"address"))set("location.address",changes.address);
  if(changes.week)set("footer.openingHours",changes.week.map(({open,close,closed},i)=>({
    label:days[i],value:closed?"Closed":open===close?"24 hours":open+" – "+close+(open>close?" (+1 day)":"")
  })));
  if(section==="restaurant"&&(changes.open||changes.close)){
    for(const k of ["open","close"])if(!changes[k])set(definitions.restaurant[k][0],row.theme?.business?.restaurant?.[k]||"00:00");
  }
  return updates;
}

async function permission(client,s,writing){
  return (await client.query("select saas_control.owner_settings($1,$2,$3,$4) as access",
    [s.sid,s.version,s.actor,writing])).rows[0]?.access;
}
// The existing legal-identity and advance editors remain the only write paths.
async function guardExisting(req,res,next){
  if(req.method==="GET"||!req.staffPlan?.managed)return next();
  const path=req.originalUrl.split("?")[0].replace(/\/+$/,"").toLowerCase();
  const advance=path==="/api/staff/room-booking/advance-policy";
  const tax=path.startsWith("/api/staff/room-management/tax/")&&!path.endsWith("/preview");
  const bill=/^\/api\/staff\/(room-checkout|food-order)-bill\/format(?:\/(?:reset|logo))?$/.exec(path);
  if(!advance&&!tax&&!bill)return next();
  try{
    const scope=getTenantRequestScope(req);
    const access=req.authPrincipal?.role==="owner" && await withTenantTransaction(scope,c=>permission(c,{
      sid:req.authSession.session_id,version:req.authSession.version,actor:req.authPrincipal.principal_id
    },false),{readOnly:true});
    if(access?.[advance?"advance":"billing"]&&access[bill?.[1]==="food-order"?"food":"rooms"])return next();
    return res.status(403).json({success:false,message:"This setting requires owner access and business permission."});
  }catch{return res.status(503).json({success:false,message:"Could not verify business permission."});}
}
const filter="tenant_id=$1 and property_id=$2 and hotel_slug=$3";
const select="select p.hotel_name,p.contact,p.location,p.tagline,p.owner_whatsapp_number,p.branding,p.hero,p.theme,"+
  "p.reservation,p.social,p.footer,p.gst_percent,p.updated_at::text as stamp,o.customer_ordering_enabled as channel,"+
  "jsonb_build_object('configured',t.is_configured,'enabled',t.gst_enabled,'registered',t.gst_registered,'mode',t.default_tax_mode) as tax "+
  "from public.hotel_profiles p left join public.hotel_room_tax_settings t using(tenant_id,property_id,hotel_slug) "+
  "left join public.hotel_ordering_settings o using(tenant_id,property_id,hotel_slug) where "+filter;
function settingsRouter({transaction,fail,run}){
  const router=express.Router();
  const uploadOne=multer({storage:multer.memoryStorage(),limits:{files:1,fileSize:5242880,fields:1,fieldSize:32768}}).single("photo");
  const parse=(req,res,next)=>req.is("multipart/form-data")?uploadOne(req,res,e=>e?
    res.status(400).json({success:false,message:"Select one photo up to 5 MB."}):next()):next();
  const handle=run(async(req,res)=>{
    const s=req.ownerScope,writing=req.method==="PATCH",ids=[s.tenantId,s.propertyId,s.propertySlug];
    let placed,section,stamp,changes;
    if(writing){
      let form=req.body;
      if(req.is("multipart/form-data")){
        try{form=JSON.parse(req.body.entry);}catch{fail(400,"Invalid form.");}
      }
      const input=envelope.safeParse(form);
      if(!input.success)fail(400,"Invalid settings request.");
      ({section,stamp}=input.data);
      const parsed=models[section].safeParse(input.data.changes);
      if(!parsed.success)fail(400,"Check "+(parsed.error.issues[0].path[0]||"the submitted fields")+" and try again.");
      changes=parsed.data;
      if(req.file){
        if(!["profile","website"].includes(section))fail(400,"Invalid photo section.");
        const access=await transaction(s,c=>permission(c,s,false),{readOnly:true});
        if(!access?.[section])fail(403,"Editing disabled.");
        const key=section==="profile"?"logo":"banner";
        placed=await upload(req.file,s,s.propertySlug,key);
        changes[key]=placed.url;
      }
      if(!Object.keys(changes).length)fail(400,"No changes.");
    }
    let result;
    try{
      result=await transaction(s,async c=>{
        const {rows}=await c.query(select.replace("select ","select saas_control.owner_settings($4,$5,$6,$7) as access, ")+
          (writing?" for update of p":""),[...ids,s.sid,s.version,s.actor,writing]);
        const row=rows[0],access=row?.access;
        if(!access||writing&&access[section]!==true)fail(403,req.staffPlan?.legacyWebsite===true
          ?"Ask your SaaS administrator to enable editing in Business permissions."
          :"Editing is disabled for this plan or business.");
        if(writing){
          if(row.stamp!==stamp)fail(409,"Settings changed elsewhere. Reopen Business settings before saving.");
          const updates=apply(row,section,changes);
          const columns=Object.keys(updates);
          const sql="update public.hotel_profiles set "+columns.map((col,i)=>col+"=$"+(4+i)).join(",")+
            ",updated_at=clock_timestamp() where "+filter+" returning updated_at::text as stamp";
          const saved=await c.query(sql,[...ids,...Object.values(updates)]);
          if(saved.rowCount!==1)fail(409,"Settings changed. Reopen to review.");
          Object.assign(row,updates,saved.rows[0]);
        }
        return present(row,access);
      },{readOnly:!writing,orderSetup:writing});
    }catch(e){
      if(placed&&(e.ownerStatus||e.code==="P0001"||e.code==="23514"))await placed.undo().catch(()=>{});
      throw e;
    }
    if(writing)invalidateCachedPublicRoutePrefix("hotel:"+s.propertySlug+":");
    res.json({success:true,...result});
  });
  router.get("/",handle);
  router.patch("/",parse,handle);
  return router;
}
module.exports={settingsRouter,guardExisting,apply,present,models};
