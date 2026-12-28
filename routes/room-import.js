"use strict";
// The server resolves names inside the owner scope. No incoming property, status,
// foreign key, tax or payment values are accepted.
const {z}=require("zod");
const {createHash}=require("node:crypto");
const {managerRoomCreateSchema}=require("../validators/room-operations");
const name=n=>z.string().trim().max(n).regex(/^(?![=+@-])[^<>\x00-\x1f\x7f]*$/u);
const room=z.object({
  number:name(80).min(1),title:name(160),floor:name(80),type:name(80),
  adults:z.number().int().min(1).max(100),rate:z.number().int().positive().max(1000000000)
}).strict();
const date=z.iso.date();
const booking=z.object({reference:name(60).min(1),number:name(80).min(1),arrival:date,departure:date,
  advance:z.number().int().min(0).max(1000000000)}).strict().refine(v=>v.arrival<v.departure);
const batch=z.object({rows:z.array(room).min(1).max(100),preview:z.string().regex(/^[a-f0-9]{64}$/).optional()}).strict();
const handover=z.object({rows:z.array(booking).min(1).max(200)}).strict();
const norm=s=>s.normalize("NFKC").trim().toLowerCase().replace(/\s+/gu," ");
const where="tenant_id=$1 and property_id=$2 and hotel_slug=$3";
const failure=(ownerStatus,message)=>{throw Object.assign(new Error(message),{ownerStatus});};
const validation=parsed=>{
  if(!parsed.success){
    const row=parsed.error.issues[0].path[1];
    failure(400,"Check "+(Number.isInteger(row)?"entry "+(row+1):"the template and row limit")+". Use positive room rates, whole adult counts and valid dates.");
  }
  return parsed.data;
};
async function load(db,scope,write){
  const keys=[scope.tenantId,scope.propertyId,scope.propertySlug];
  const rights=(await db.query("select saas_control.owner_resources($1) as limits",[write])).rows[0]?.limits?.rooms;
  if(rights?.allowed!==true)failure(403,"Check the Rooms permission and subscription.");
  const existing=(await db.query("select id::text,room_number,is_active from public.rooms where "+where,keys)).rows;
  return {keys,rights,existing};
}
async function importRooms(db,scope,data){
  const write=!!data.preview;
  const {keys,rights,existing}=await load(db,scope,write);
  if(!Number.isSafeInteger(rights.effective)||!Number.isSafeInteger(rights.used)||rights.used+data.rows.length>rights.effective)
    failure(409,"Room limit exceeded. Check available slots before importing.");
  const floors=(await db.query("select id::text,floor_code,floor_name from public.hotel_floors where "+where+" and is_active",keys)).rows;
  const types=(await db.query("select id::text,name from public.room_types where "+where+" and is_active",keys)).rows;
  const seen=new Set(existing.map(r=>norm(r.room_number)));
  const rows=data.rows.map((row,i)=>{
    const key=norm(row.number),issues=[];
    if(seen.has(key))issues.push("Duplicate room number");
    seen.add(key);
    const f=floors.filter(f=>[f.floor_name,f.floor_code].some(s=>s&&norm(s)===norm(row.floor)));
    const t=types.filter(t=>norm(t.name)===norm(row.type));
    if(row.floor&&f.length!==1)issues.push("Use a unique active floor name or code");
    if(row.type&&t.length!==1)issues.push("Use an existing active room type");
    const value={roomNumber:row.number,title:row.title||row.number,capacity:row.adults,maxAdults:row.adults,
      basePrice:row.rate/100,floorId:row.floor&&f.length===1?Number(f[0].id):null,
      roomTypeId:row.type&&t.length===1?Number(t[0].id):null};
    if(value.floorId)value.floor=f[0].floor_name;
    if(!managerRoomCreateSchema.safeParse(value).success)issues.push("Invalid room details");
    return {entry:i+1,value,issues};
  });
  const ready=rows.every(r=>!r.issues.length);
  const preview=ready?createHash("sha256").update(JSON.stringify([keys,scope.actor,scope.sid,rows])).digest("hex"):null;
  if(!write)return {preview,issues:rows.map(r=>r.issues)};
  if(!ready||preview!==data.preview)failure(409,"Inventory or file changed. Check inventory and preview again.");
  const payload=rows.map(r=>r.value);
  const result=await db.query('INSERT INTO public.rooms (tenant_id,property_id,hotel_slug,room_number,title,capacity,max_adults,base_price,floor_id,floor,room_type_id) '+
    'SELECT $1,$2,$3,x."roomNumber",x.title,x.capacity,x.capacity,x."basePrice",x."floorId",coalesce(x.floor,\'\'),x."roomTypeId" '+
    'FROM jsonb_to_recordset($4::jsonb) AS x("roomNumber" text,title text,capacity int,"basePrice" numeric,"floorId" bigint,floor text,"roomTypeId" bigint) RETURNING id::text,room_number',
    [...keys,JSON.stringify(payload)]);
  if(result.rowCount!==rows.length)failure(409,"Room count changed. Preview again.");
  const logged=await db.query("insert into public.room_operation_audit(tenant_id,property_id,hotel_slug,actor_id,actor_role,action,target_type,target_id,old_value,new_value,reason) "+
    "select $1,$2,$3,$4,'owner','room_created','room',r.id::text,'{}'::jsonb,to_jsonb(r),'Excel / CSV import' "+
    "from public.rooms r where "+where+" and r.id=any($5::bigint[])",[...keys,scope.actor,result.rows.map(r=>r.id)]);
  if(logged.rowCount!==rows.length)failure(409,"Could not audit every room.");
  return {created:result.rowCount};
}
async function reviewBookings(db,scope,data){
  const {keys,existing}=await load(db,scope,false);
  const requested=data.rows.map(row=>{
    const matches=existing.filter(r=>r.is_active&&norm(r.room_number)===norm(row.number));
    return {...row,id:matches.length===1?matches[0].id:null};
  });
  const {rows}=await db.query("select x.idx::int from jsonb_array_elements($4::jsonb) with ordinality x(v,idx) where exists("+
    "select 1 from public.room_bookings b where "+where+" and room_id=(v->>'id')::bigint and booking_status in ('pending','confirmed','checked_in') "+
    "and check_in_date<(v->>'departure')::date and check_out_date>(v->>'arrival')::date)",[...keys,JSON.stringify(requested)]);
  return {issues:requested.map((x,i)=>{
    const issues=[];
    if(!x.id)issues.push("Check room number and active status");
    if(requested.some((v,j)=>i!==j&&norm(v.reference)===norm(x.reference)))issues.push("Repeated source reference");
    if(x.id&&requested.some((v,j)=>i!==j&&v.id===x.id&&v.arrival<x.departure&&x.arrival<v.departure))issues.push("Overlapping spreadsheet stay");
    if(rows.some(r=>r.idx===i+1))issues.push("Existing reservation overlaps");
    return issues;
  }),advanceMinor:requested.reduce((acc,v)=>acc+v.advance,0)};
}
function mount(router,transaction,run){
  for(const [url,schema,handle] of [["/room-import",batch,importRooms],["/booking-review",handover,reviewBookings]]){
    router.post(url,run(async(req,res)=>{
      const data=validation(schema.safeParse(req.body));
      try{
        const value=await transaction(req.ownerScope,db=>handle(db,req.ownerScope,data),{readOnly:!data.preview});
        res.json({success:true,...value});
      }catch(e){
        if(["23505","23503","23514","40001","40P01"].includes(e.code))failure(409,"Inventory changed. Check rooms before retrying.");
        throw e;
      }
    }));
  }
}
module.exports={mount,importRooms,reviewBookings,batch,handover};
