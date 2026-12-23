"use strict";
const express=require("express");
const multer=require("multer");
const {randomUUID}=require("node:crypto");
const {z}=require("zod");
const {requireStaffAuth}=require("../middleware/require-staff-auth");
const {getTenantRequestScope}=require("../utils/tenant-request-context");
const {withTenantTransaction}=require("../utils/tenant-database");
const {buildPropertyStoragePath}=require("../utils/storage-object-scope");
const {invalidatePublicMenuCache,invalidateCachedPublicRoutePrefix}=require("../utils/public-route-cache");

const text=max=>z.string().trim().max(max).regex(/^[^<>\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*$/);
const address=text(2000).refine(s=>{
  if (!s) return true;
  if (/[\s\\'"<>]/.test(s)) return false;
  if (/^(?:\/(?!\/)|\.?\/?img\/)/.test(s)) return !s.includes("..");
  try {const url=new URL(s);return /^https:\/\//i.test(s)&&url.protocol==="https:"&&!url.username&&!url.password;} catch{return false;}
});
const common={active:z.boolean(),position:z.number().int().min(0).max(1000000),image:address,alt:text(300)};
const dish={...common,name:text(150).min(2),description:text(2000),category:text(120).min(1),
  price:z.number().finite().min(0).max(10000000).refine(v=>Math.abs(Math.round(v*100)-v*100)<0.000001),
  badge:text(100),tag:text(100)};
const date=z.iso.date().nullable(), time=z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullable();
const child=z.object({key:text(120).min(1),quantity:z.number().int().min(1).max(100)}).strict();
const models={
  items:dish,
  categories:{...common,name:text(120).min(2),description:text(1000),staff:z.boolean(),website:z.boolean(),qr:z.boolean()},
  combos:{...dish,children:z.array(child).min(2).max(50),startDate:date,endDate:date,startTime:time,endTime:time},
  gallery:{...common,alt:text(300).min(2),layout:z.enum(["standard","large","wide","tall"])}
};
const stamp=z.string().min(1).max(64);
function parse(kind,method,body){
  if (method==="DELETE") return z.object({stamp}).strict().safeParse(body);
  const shape=z.object({...models[kind],...(method==="PATCH"?{stamp}:{})}).strict();
  return (kind==="combos"?shape.refine(v=>
    new Set(v.children.map(row=>row.key)).size===v.children.length &&
    (!v.startDate||!v.endDate||v.startDate<=v.endDate) &&
    (!!v.startTime===!!v.endTime) && (!v.startTime||v.startTime!==v.endTime)):shape).safeParse(body);
}
const fail=(status,message)=>{throw Object.assign(new Error(message),{catalogueStatus:status});};
const scope="tenant_id=$1 and property_id=$2 and hotel_slug=$3";
const commonSelect='id::text,updated_at::text as stamp';
const queries={
  items:"public.menu_items",combos:"public.menu_items",
  categories:"public.menu_categories",gallery:"public.gallery_items"
};
const filters={
  categories:"true",gallery:"is_archived is not true",
  combos:"is_archived is not true and item_type='combo'",
  items:"is_archived is not true and item_type is distinct from 'combo'"
};
const names={items:"Menu items",categories:"Categories",combos:"Combo offers",gallery:"Gallery images"};
function checkRules(rules,kind,create) {
  const rule=rules?.[kind];
  if (rule?.allowed!==true) fail(403,"Owner access is disabled for this section. Check the subscription and business permissions.");
  if (create && !(rule.used<rule.effective)) fail(409,names[kind]+" limit reached ("+rule.used+" of "+rule.effective+"). Remove an entry or ask the founder to review the limit.");
}
async function resources(client,write=false) {
  return (await client.query("select saas_control.owner_resources($1) as limits",[write])).rows[0]?.limits;
}
async function list(client,keys,kind,query){
  const page=Math.max(1,Math.min(1000000,Number.parseInt(query.page,10)||1));
  const args=[...keys,String(query.search||"").trim().slice(0,120),32,(page-1)*32];
  const dish=kind==="items" || kind==="combos";
  const projection=kind==="categories"?
    'category_key as key,name,description,display_order as position,is_active as active,staff_enabled as staff,website_enabled as website,qr_enabled as qr,default_image_url as image,image_alt_text as alt':
    kind==="gallery"?'image_url as image,alt,layout_variant as layout,sort_order as position,is_active as active':
    'item_id as key,catalogue_code as "importCode",category,name,description,price::float8,image,alt,badge,tag,is_available as active,sort_order as position';
  const {rows}=await client.query(`select ${commonSelect},${projection},count(*) over()::int as matches
    from ${queries[kind]} where ${scope} and ${filters[kind]} and
    strpos(lower(coalesce(${kind==="gallery"?"alt":"name"},'')),lower($4))>0
    order by position,id desc limit $5 offset $6`,args);
  const data={rows,page,count:rows[0]?.matches||0};
  if(dish) data.categories=(await client.query("select category_key as key,name,is_active as active from public.menu_categories where "+scope+" order by display_order,name",keys)).rows;
  if(kind==="combos"){
    data.items=(await client.query("select item_id as key,name,is_available as active from public.menu_items where "+scope+" and "+filters.items+" order by name",keys)).rows;
    if(rows.length){
      const params=[...keys,rows.map(r=>r.key)];
      const where=" where "+scope+" and combo_item_id=any($4::text[])";
      const parts=(await client.query("select combo_item_id,child_item_id as key,quantity from public.menu_combo_items"+where+" order by sort_order,id",params)).rows;
      const windows=(await client.query('select combo_item_id,start_date::text as "startDate",end_date::text as "endDate",to_char(start_time,\'HH24:MI\') as "startTime",to_char(end_time,\'HH24:MI\') as "endTime" from public.menu_combo_settings'+where,params)).rows;
      for(const row of rows){
        Object.assign(row,windows.find(w=>w.combo_item_id===row.key));
        row.children=parts.filter(v=>v.combo_item_id===row.key).map(({key,quantity})=>({key,quantity}));
      }
    }
  }
  return data;
}
async function mutate(client,keys,kind,id,input,method,access,storagePath){
  const table=queries[kind], changing=Boolean(id), combo=kind==="combos", gallery=kind==="gallery", category=kind==="categories";
  const where=scope+" and "+filters[kind];
  let prev;
  if(changing){
    const select=category?"category_key,website_enabled,qr_enabled,default_image_url,image_storage_path":
      gallery?"image_url,storage_path":"item_id";
    prev=(await client.query("select "+select+" from "+table+" where "+where+" and id=$4 and updated_at::text=$5 for update",[...keys,id,input.stamp])).rows[0];
    if(!prev)fail(409,"Entry unavailable or changed. Reload the list before editing.");
  }
  if(method==="DELETE"){
    if(category){
      const found=await client.query("select 1 from public.menu_items where "+scope+" and category=$4 and is_archived is not true limit 1",[...keys,prev.category_key]);
      if(found.rowCount)fail(409,"Move or remove this category’s dishes and combos first.");
      await client.query("delete from public.menu_categories where "+scope+" and id=$4",[...keys,id]);
    }else{
      if(kind==="items"){
        const parents=await client.query("select 1 from public.menu_combo_items where "+scope+
          " and child_item_id=$4 and combo_item_id in (select item_id from public.menu_items where "+scope+" and "+filters.combos+") limit 1",[...keys,prev.item_id]);
        if(parents.rowCount)fail(409,"Remove this dish from its combo offers first.");
      }
      await client.query("update "+table+" set is_archived=true,updated_at=clock_timestamp(),"+
        (gallery?"is_active":"is_available")+"=false where "+scope+" and id=$4",[...keys,id]);
    }
    return {id};
  }
  const v=input;
  const identity=()=>randomUUID().replaceAll("-","");
  let record;
  if(category){
    if((v.website&&!prev?.website_enabled&&!access.website)||(v.qr&&!prev?.qr_enabled&&!access.qr_ordering))
      fail(403,"The current plan does not include that category channel.");
    record={name:v.name,description:v.description,display_order:v.position,is_active:v.active,staff_enabled:v.staff,
      is_published:v.website||v.qr,website_enabled:v.website,qr_enabled:v.qr,
      default_image_url:v.image,image_alt_text:v.alt};
    if(v.image!==prev?.default_image_url)Object.assign(record,{default_thumbnail_url:null,image_storage_path:storagePath||null});
    if(!changing){record.category_key="cat-"+identity();record.slug=record.category_key;}
  }else if(gallery){
    if(!v.image)fail(400,"Choose a photo or enter an HTTPS image link.");
    record={alt:v.alt,layout_variant:v.layout,is_active:v.active,sort_order:v.position,image_url:v.image};
    if(v.image!==prev?.image_url)record.storage_path=storagePath||null;
  }else{
    const valid=await client.query("select is_active from public.menu_categories where "+scope+" and category_key=$4",[...keys,v.category]);
    if(!valid.rows.length || (v.active&&!valid.rows[0].is_active))fail(409,"Choose an active category for available dishes.");
    record={name:v.name,description:v.description,price:v.price,image:v.image,alt:v.alt,tag:v.tag,
      badge:v.badge,sort_order:v.position,is_available:v.active,category:v.category};
    if(!changing)Object.assign(record,{item_type:combo?"combo":"single",item_id:(combo?"combo-":"dish-")+identity()});
    if(combo){
      const validItems=await client.query("select distinct item_id from public.menu_items where "+scope+
        " and "+filters.items+" and item_id=any($4::text[])",[...keys,v.children.map(c=>c.key)]);
      if(validItems.rowCount!==v.children.length)fail(409,"Choose distinct existing dishes in this property.");
    }
  }
  // Column names come only from the fixed maps above. Scope is always from the session.
  const columns=Object.keys(record),args=[...keys,...Object.values(record)];
  const marks=columns.map((_,i)=>"$"+(i+4));
  const written=changing?
    await client.query("update "+table+" set "+columns.map((column,i)=>column+"="+marks[i]).join(",")+
      ",updated_at=clock_timestamp() where "+where+" and id=$"+(args.length+1)+" returning id::text",[...args,id]):
    await client.query("insert into "+table+"(tenant_id,property_id,hotel_slug,"+columns.join(",")+
      ") values($1,$2,$3,"+marks.join(",")+") returning id::text",args);
  if(!written.rowCount)fail(409,"This record could not be saved. Refresh the list.");
  if(combo){
    const head=[...keys,prev?.item_id||record.item_id];
    if(changing)await client.query("delete from public.menu_combo_items where "+scope+" and combo_item_id=$4",head);
    await client.query(`insert into public.menu_combo_items
      (tenant_id,property_id,hotel_slug,combo_item_id,child_item_id,quantity,sort_order)
      select $1,$2,$3,$4,part.key,part.quantity,part.position from jsonb_to_recordset($5::jsonb)
        part(key text,quantity int,position int)`,[...head,JSON.stringify(v.children.map((c,position)=>({...c,position})))]);
    await client.query(`insert into public.menu_combo_settings as s
      (tenant_id,property_id,hotel_slug,combo_item_id,start_date,end_date,start_time,end_time)
      values ($1,$2,$3,$4,$5,$6,$7,$8)
      on conflict(hotel_slug,combo_item_id) do update set start_date=$5,end_date=$6,start_time=$7,end_time=$8,updated_at=clock_timestamp()
      where s.tenant_id=$1 and s.property_id=$2`,[...head,v.startDate,v.endDate,v.startTime,v.endTime]);
  }
  return written.rows[0];
}

async function photoBytes(file,kind){
  const sharp=require("sharp");
  let bytes;
  try{
    const image=sharp(file.buffer,{limitInputPixels:32000000});
    const meta=await image.metadata();
    if(!["jpeg","png","webp"].includes(meta.format))throw new Error();
    bytes=await image.rotate().resize({width:kind==="logo"?512:kind==="banner"?1920:kind==="gallery"?1800:1100,height:kind==="logo"?512:undefined,fit:"inside",withoutEnlargement:true}).webp({quality:84}).toBuffer();
  }catch{fail(400,"Choose a valid JPEG, PNG or WebP photo up to 5 MB and 32 megapixels.");}
  return bytes;
}
async function upload(file,ctx,slug,kind){
  const bytes=await photoBytes(file,kind);
  const path=buildPropertyStoragePath({...ctx,propertySlug:slug},["logo","banner","gallery"].includes(kind)?kind:"menu",randomUUID()+".webp");
  const bucket=require("../utils/supabase").supabase.storage.from("hotel-assets");
  const result=await bucket.upload(path,bytes,{contentType:"image/webp",cacheControl:"31536000",upsert:false});
  if(result.error)fail(503,"Photo upload failed. Try a smaller photo or use an HTTPS link.");
  return {path,url:bucket.getPublicUrl(path).data.publicUrl,undo:()=>bucket.remove([path])};
}

function buildCatalogueRouter({auth=requireStaffAuth,transaction=withTenantTransaction,storePhoto=upload}={}){
  const router=express.Router();
  router.use(auth,(req,res,next)=>{
    res.set("Cache-Control","private, no-store");
    const p=req.authPrincipal, plan=req.staffPlan;
    if(req.staffRole!=="owner" || p?.role!=="owner" || p.principal_type!=="hotel_staff" ||
      !req.authSession?.session_id || !plan?.allowed || (plan.legacyWebsite!==true&&(!plan.managed||!plan.commercialActive)) ||
      !p.hotel_slug || p.hotel_slug!==req.staffHotelSlug) return res.status(403).json({success:false,message:"An active, subscribed owner account is required."});
    next();
  });
  const photo=multer({storage:multer.memoryStorage(),limits:{files:1,fileSize:5242880,fields:1,fieldSize:32768}}).single("photo");
  const read=(req,res,next)=>req.is("multipart/form-data")?photo(req,res,error=>error?
    res.status(400).json({success:false,message:"Select a single photo up to 5 MB."}):next()):next();
  async function handle(req,res){
    const {kind,id}=req.params, write=req.method!=="GET", create=req.method==="POST";
    if((kind&&!Object.hasOwn(models,kind))||(id&&(!/^[1-9][0-9]{0,18}$/.test(id)||BigInt(id)>9223372036854775807n)))return res.sendStatus(404);
    let placed;
    try{
      const ctx=getTenantRequestScope(req),p=req.authPrincipal;
      if(String(p.tenant_id)!==ctx.tenantId||String(p.property_id)!==String(ctx.propertyId))return res.sendStatus(403);
      const keys=[ctx.tenantId,ctx.propertyId,p.hotel_slug];
      let values;
      if(write){
        let data=req.body;
        if(req.is("multipart/form-data")){try{data=JSON.parse(req.body.entry);}catch{fail(400,"Invalid form.");}}
        const input=parse(kind,req.method,data);
        if(!input.success)fail(400,"Review the required fields, prices, image URL, dates and unique combo items.");
        values=input.data;
        if(req.file){
          const rights=await transaction(ctx,client=>resources(client),{readOnly:true});
          checkRules(rights,kind,create);
          placed=await upload(req.file,ctx,p.hotel_slug,kind);
          values.image=placed.url;
        }
      }
      const caps=req.staffPlan.legacyWebsite===true?{website:true}:req.staffPlan.capabilities||{};
      const result=await transaction(ctx,async client=>{
        const limits=await resources(client,write);
        if(req.staffPlan.legacyWebsite===true && !["items","categories","combos","gallery"].some(k=>limits?.[k]?.allowed))
          fail(403,"Ask the administrator to enable catalogue editing.");
        if(!kind)return {resources:limits,channels:{website:!!caps.website,qr:!!caps.qr_ordering}};
        checkRules(limits,kind,create);
        if(!write)return {resources:limits,...await list(client,keys,kind,req.query)};
        return mutate(client,keys,kind,id,values,req.method,caps,placed?.path);
      },{readOnly:!write});
      placed=null;
      if(write){
        if(kind==="gallery")invalidateCachedPublicRoutePrefix("gallery:"+p.hotel_slug+":");
        else invalidatePublicMenuCache(p.hotel_slug);
      }
      return res.status(create?201:200).json({success:true,...result});
    }catch(error){
      if(placed && (error.catalogueStatus||error.code==="23505"||error.code==="P0001"))await placed.undo().catch(()=>{});
      const deny=(status,message)=>res.status(status).json({success:false,message});
      if(error.catalogueStatus)return deny(error.catalogueStatus,error.message);
      if(error.message==="TASK8_RESOURCE_LIMIT_REACHED")return deny(409,"Business limit reached. Refresh the list.");
      if(error.message==="TASK8_OWNER_RESOURCE_DISABLED")return deny(403,"Permission revoked. Refresh the list.");
      if(error.code==="23505")return deny(409,"A record with that name already exists.");
      if(["40001","40P01","23503"].includes(error.code))return deny(409,"The catalogue changed or this entry is still in use. Refresh the list.");
      console.error("Owner catalogue transaction failed",kind,req.method,error.code||"unknown");
      return deny(503,"Catalogue unavailable. Refresh the list before retrying.");
    }
  }
  require("./menu-bulk").mount(router,{transaction,resources,checkRules,parse,mutate,upload:storePhoto});
  router.get("/",handle);
  router.get("/:kind",handle);
  router.post("/:kind",read,handle);
  router.patch("/:kind/:id",read,handle);
  router.delete("/:kind/:id",handle);
  return router;
}
module.exports={photoBytes,upload,buildCatalogueRouter,checkRules,parse,mutate,list};
