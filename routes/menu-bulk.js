"use strict";
// Mounted behind the existing owner and subscription checks. All changes to a batch
// commit together, including the history used by undo.
const {z}=require("zod");
const {randomUUID}=require("node:crypto");
const multer=require("multer");
const {getTenantRequestScope}=require("../utils/tenant-request-context");
const {invalidatePublicMenuCache}=require("../utils/public-route-cache");
const scope="tenant_id=$1 and property_id=$2 and hotel_slug=$3";
const dishes="public.menu_items where "+scope+" and is_archived is not true and item_type is distinct from 'combo'";
const fail=(status,message)=>{throw Object.assign(new Error(message),{catalogueStatus:status});};
const norm=v=>v.trim().normalize("NFKC").toLowerCase().replace(/\s+/gu," ");
const money=z.number().int().min(0).max(1000000000);
const match={id:z.string().regex(/^\d{1,19}$/),stamp:z.string().min(1).max(64)};
const revision=z.uuid();
const batch=rows=>z.array(z.strictObject(rows)).min(1).max(500);
const changes=z.discriminatedUnion("operation",[
  z.strictObject({operation:z.literal("undo"),request:revision,original:revision}),
  z.strictObject({operation:z.literal("photos"),request:revision,rows:z.array(z.strictObject(match)).min(1).max(5)}),
  z.strictObject({operation:z.literal("prices"),request:revision,rows:batch({...match,before:money,after:money})}),
  z.strictObject({operation:z.literal("import"),request:revision,newCategories:z.array(z.string().max(120)).max(500),
    rows:batch({code:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/),name:z.string(),category:z.string(),
      price:money,description:z.string(),tag:z.string(),active:z.boolean()})})
]);
async function read(db,keys,query){
  if(query.history!==undefined){
    const page=Math.max(1,Math.min(1000000,parseInt(query.history,10)||1));
    const {rows}=await db.query(`select id,created_at as "at",operation,reverses,jsonb_array_length(changes) as count,
      exists(select from public.menu_batches u where u.tenant_id=$1 and u.property_id=$2 and u.hotel_slug=$3 and u.reverses=b.id) as undone
      from public.menu_batches b where ${scope} and operation in ('prices','undo')
      order by created_at desc,id desc limit 21 offset $4`,[...keys,20*(page-1)]);
    return {history:rows.slice(0,20),more:rows.length>20};
  }
  if(query.detail!==undefined)return {batch:await detail(db,keys,query.detail)};
  const categories=(await db.query("select category_key as key,name,is_active as active from public.menu_categories where "+scope+" order by name",keys)).rows;
  const rows=(await db.query(`select id::text,updated_at::text as stamp,coalesce(catalogue_code,item_id) as code,
    name,category,price::float8,description,tag,is_available as active,image from ${dishes} order by name,id`,keys)).rows;
  return {categories,rows};
}
async function detail(db,keys,id){
  if(!revision.safeParse(id).success)fail(400,"Invalid price revision.");
  const {rows}=await db.query("select id,operation,changes from public.menu_batches where "+scope+
    " and id=$4 and operation in ('prices','undo')",[...keys,id]);
  if(!rows[0])fail(404,"Price revision unavailable.");
  return rows[0];
}
async function insert(db,keys,v,limits,{parse,mutate,checkRules}){
  const counts=limits.items;
  if(counts.used+v.rows.length>counts.effective)fail(409,"Menu item limit exceeded. Check available slots.");
  const cats=(await db.query("select category_key as key,name,is_active as active from public.menu_categories where "+scope+" for share",keys)).rows;
  const existing=(await db.query("select name,category,coalesce(catalogue_code,item_id) as code from "+dishes,keys)).rows;
  const codeSet=new Set(existing.map(x=>norm(x.code))),pairs=new Set(existing.map(x=>x.category+":"+norm(x.name)));
  const categories=new Map();
  for(const c of cats){
    const k=norm(c.name);
    if(!categories.has(k)||c.active)categories.set(k,c);
  }
  const newNames=new Set(v.newCategories.map(norm));
  const used=new Set(v.rows.map(x=>norm(x.category)));
  if(newNames.size){
    checkRules(limits,"categories",true);
    if(limits.categories.used+newNames.size>limits.categories.effective)fail(409,"Category limit exceeded.");
    for(const name of v.newCategories){
      const k=norm(name);
      if(categories.has(k)||!used.has(k))fail(409,"Category list changed. Review the file again.");
      const category=parse("categories","POST",{name,staff:true,website:false,qr:false,active:true,description:"",position:0,image:"",alt:""});
      if(!category.success)fail(400,"Check the new category names.");
      const {id}=await mutate(db,keys,"categories",null,category.data,"POST",{});
      const created=(await db.query("select category_key as key,is_active as active from public.menu_categories where "+scope+" and id=$4",[...keys,id])).rows[0];
      categories.set(k,created);
    }
  }
  const entries=v.rows.map((r,i)=>{
    const cat=categories.get(norm(r.category)),code=norm(r.code);
    if(!cat||(!cat.active&&r.active))fail(409,"Check category availability for "+r.code+".");
    const value={name:r.name,description:r.description,price:r.price/100,tag:r.tag,category:cat.key,active:r.active,position:i,image:"",alt:"",badge:""};
    const parsed=parse("items","POST",value);
    if(!parsed.success)fail(400,"Check name, type, description and price for "+r.code+".");
    const pair=cat.key+":"+norm(r.name);
    if(codeSet.has(code)||pairs.has(pair))fail(409,"Duplicate code or dish in this category for "+r.code+". Refresh and review.");
    codeSet.add(code);pairs.add(pair);
    return {...parsed.data,code:r.code,key:"dish-"+randomUUID().replaceAll("-","")};
  });
  const {rows}=await db.query(`insert into public.menu_items
    (tenant_id,property_id,hotel_slug,item_id,item_type,catalogue_code,name,category,price,tag,description,is_available,sort_order,image,alt,badge)
    select $1,$2,$3,x.key,'single',x.code,x.name,x.category,x.price,x.tag,x.description,x.active,x.position,'','',''
    from jsonb_to_recordset($4::jsonb) x(key text,code text,name text,category text,price numeric,tag text,description text,active boolean,position int)
    returning id::text,catalogue_code as code`,[...keys,JSON.stringify(entries)]);
  if(rows.length!==entries.length)fail(409,"Some dishes could not be created.");
  return rows;
}
async function apply(db,keys,v,limits,deps,photos){
  if(v.operation==="import")return insert(db,keys,v,limits,deps);
  let edits=v.rows;
  if(v.operation==="undo"){
    const entry=await detail(db,keys,v.original);
    if(entry.operation!=="prices")fail(409,"Choose an original price change.");
    edits=entry.changes.map(x=>({id:x.id,stamp:x.stamp,before:x.after,after:x.before}));
  }
  if(new Set(edits.map(x=>x.id)).size!==edits.length)fail(400,"Choose each dish once.");
  const rows=(await db.query("select id::text,name,price,updated_at::text as stamp from "+dishes+
    " and id::text=any($4::text[]) order by id for update",[...keys,edits.map(x=>x.id)])).rows;
  const current=new Map(rows.map(r=>[r.id,r]));
  const isPhoto=v.operation==="photos";
  const update=edits.map((x,i)=>{
    const r=current.get(x.id);
    if(!r||x.stamp!==r.stamp||(!isPhoto&&(x.before!==Math.round(Number(r.price)*100)||x.after===x.before)))
      fail(409,"A selected dish changed or is unavailable. Nothing was applied. Reload and review.");
    return isPhoto?{id:x.id,image:photos[i].url}:{...x,name:r.name};
  });
  const result=await db.query(`update public.menu_items m set ${isPhoto?"image=x.image":"price=x.new_price / 100.0"},updated_at=clock_timestamp()
    from jsonb_to_recordset($4::jsonb) x(key text,new_price bigint,image text)
    where ${scope} and m.id::text=x.key and m.is_archived is not true and m.item_type is distinct from 'combo'
    returning m.id::text,m.updated_at::text as stamp`,[...keys,JSON.stringify(update.map(x=>({key:x.id,new_price:x.after,image:x.image})))]);
  if(result.rowCount!==edits.length)fail(409,"Refresh the menu and try again.");
  const stamps=new Map(result.rows.map(r=>[r.id,r.stamp]));
  return update.map(r=>({...r,stamp:stamps.get(r.id)}));
}
function mount(router,deps){
  const {checkRules,transaction,resources,upload}=deps;
  const photos=multer({storage:multer.memoryStorage(),limits:{fileSize:5242880,files:5,fields:1,fieldSize:4096}}).array("photo",5);
  const multipart=(req,res,next)=>req.is("multipart/form-data")?photos(req,res,err=>err?
    res.status(400).json({success:false,message:"Upload up to five photos per batch, each up to 5 MB."}):next()):next();
  async function handle(req,res){
    const placed=[];
    let committed=false,writing=false;
    try{
      const p=req.authPrincipal,ctx=getTenantRequestScope(req);
      if(String(p.tenant_id)!==ctx.tenantId||String(p.property_id)!==String(ctx.propertyId)||!p.principal_id)
        fail(403,"Owner context required.");
      const keys=[ctx.tenantId,ctx.propertyId,p.hotel_slug];
      const allowed=async(db,write)=>{
        const limits=await resources(db,write);
        checkRules(limits,"items",false);
        return limits;
      };
      if(req.method==="GET"){
        const result=await transaction(ctx,async db=>({resources:await allowed(db,false),...await read(db,keys,req.query)}),{readOnly:true});
        return res.json({success:true,...result});
      }
      let input=req.body;
      if(req.files)try{input=JSON.parse(req.body.entry);}catch{fail(400,"Invalid upload.");}
      const parsed=changes.safeParse(input);
      if(!parsed.success)fail(400,"Review the file, amounts and batch size (1–500 dishes).");
      const v=parsed.data;
      if((req.files?.length||0)!==(v.operation==="photos"?v.rows.length:0))fail(400,"Check the selected photos.");
      if(v.operation==="photos"){
        await transaction(ctx,async db=>{
          await allowed(db,false);
          const rows=(await db.query("select id::text,updated_at::text as stamp from "+dishes+" and id::text=any($4::text[])",[...keys,v.rows.map(r=>r.id)])).rows;
          if(rows.length!==v.rows.length||v.rows.some(x=>!rows.some(r=>r.id===x.id&&r.stamp===x.stamp)))fail(409,"Dishes changed. Match photos again.");
        },{readOnly:true});
        // Do not hold a database transaction open across storage requests.
        for(const file of req.files)placed.push(await upload(file,ctx,p.hotel_slug,"items"));
      }
      writing=true;
      const count=await transaction(ctx,async db=>{
        const limits=await allowed(db,true);
        const log=await apply(db,keys,v,limits,deps,placed);
        await db.query(`insert into public.menu_batches(tenant_id,property_id,hotel_slug,id,actor_id,operation,reverses,changes)
          values($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,[...keys,v.request,p.principal_id,v.operation,v.original||null,JSON.stringify(log)]);
        return log.length;
      },{readOnly:false});
      committed=true;
      invalidatePublicMenuCache(p.hotel_slug);
      return res.json({success:true,count});
    }catch(e){
      // Never delete an object on ambiguous commit / network failure.
      if(!committed&&(!writing||e.catalogueStatus||/^(23|40|P0)/.test(e.code||"")))await Promise.allSettled(placed.map(x=>x.undo()));
      const deny=(status,message)=>res.status(status).json({success:false,message});
      if(e.catalogueStatus)return deny(e.catalogueStatus,e.message);
      if(e.message==="TASK8_OWNER_RESOURCE_DISABLED")return deny(403,"Catalogue access disabled.");
      if(e.message==="TASK8_RESOURCE_LIMIT_REACHED")return deny(409,"Menu limit reached.");
      if(["23505","40001","40P01","23503"].includes(e.code))return deny(409,"Duplicate or stale batch. Reload the menu before retrying.");
      console.error("Menu batch failed",e.code||"unknown");
      return deny(503,"Unable to confirm the batch. Reload the menu before retrying.");
    }
  }
  router.get("/bulk",handle);
  router.post("/bulk",multipart,handle);
}
module.exports={mount};
