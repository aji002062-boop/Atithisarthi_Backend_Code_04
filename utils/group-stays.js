"use strict";
const {z}=require("zod");
const {scope,check,parse,hash,plus}=require("./pos-cashier");
const {resolveRoomBookingPricing}=require("./room-pricing");
const {buildRoomAdvancePlan,normalizeRoomAdvancePolicy}=require("./room-advance-payment");
const {staffRoomBookingCreateSchema}=require("../validators/rooms");
const {dates}=require("./operations-books");
const name=z.string().trim().min(2).max(90);
const date=z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const number=z.string().regex(/^[1-9]\d{0,17}$/);
const groupFields={
  name,phone:z.string().trim().regex(/^\+?[0-9 ()-]{8,25}$/),from:date,to:date,
  company:z.string().uuid().nullable(),rooms:z.array(z.object({room:number,guest:name,
    adults:z.number().int().min(1).max(100),children:z.number().int().min(0).max(100)}).strict()).min(2).max(40)
};
function interval(from,to) {
  const valid=d=>Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d;
  check(valid(from)&&valid(to)&&from>=dates().today&&from<to&&Date.parse(to)-Date.parse(from)<=366*86400000,
    "Choose today or a future arrival and up to 366 nights.",400);
}

async function available(db,c,from,to,ids=null) {
  interval(from,to);
  const args=[...c.keys,from,to];
  if(ids)args.push(ids);
  const where=alias=>scope.replace(/\b(tenant_id|property_id|hotel_slug)\b/g,alias+".$1");
  return (await db.query(`select r.id,r.room_number,r.capacity,r.room_type_id,r.max_adults,r.max_children,r.base_price,
    r.discount_price,r.base_occupancy,r.tax_percent from public.rooms r where ${where("r")} and r.is_active
    and r.status not in ('maintenance','inactive') ${ids?"and r.id=any($6::bigint[])":""}
    and not exists(select 1 from public.room_bookings b where ${where("b")} and b.room_id=r.id
      and b.booking_status in ('pending','confirmed','checked_in') and b.check_in_date<$5::date and b.check_out_date>$4::date)
    and not exists(select 1 from public.room_maintenance m where ${where("m")} and m.room_id=r.id
      and m.status in ('open','in_progress') and m.start_at<($5::date::timestamp at time zone 'UTC')
      and (m.end_at is null or m.end_at>($4::date::timestamp at time zone 'UTC')))
    order by r.id ${ids?"for update of r":""}`,args)).rows;
}

// Preload a single property-scoped catalogue for all requested rooms. The regular
// pricing engine still resolves nightly rates, occupancy, discounts and GST.
async function catalogue(db,c,d){
  const args=[...c.keys,d.from,d.to];
  const set=(name,where="",order="")=>`(select coalesce(json_agg(t),'[]') from
    (select * from public.${name} where ${scope} ${where} ${order}) t) ${name}`;
  const {rows:[all]}=await db.query(`select ${set("room_types")},
    ${set("hotel_room_tax_settings")},${set("hotel_room_advance_policies")},
    ${set("room_tax_rules","and status='active' and effective_from<$5::date and (effective_to is null or effective_to>=$4::date)","order by effective_from desc,version desc limit 500")},
    ${set("room_rate_plans","and is_active and minimum_stay<=($5::date-$4::date) and (start_date is null or start_date<$5::date) and (end_date is null or end_date>=$4::date)","order by priority desc,id desc")}`,args);
  return all;
}
function priceSource(all,room,slug) {
  return {from(name){
    check(["room_types","room_rate_plans","hotel_room_tax_settings","room_tax_rules"].includes(name),"Unexpected pricing source.");
    let rows=all[name];
    if(name==="room_rate_plans"&&room.room_type_id)rows=rows.filter(r=>!r.room_type_id||String(r.room_type_id)===String(room.room_type_id));
    return {
      select(){return this;},order(){return this;},or(){return this;},lte(){return this;},
      eq(k,v){
        if(k==="hotel_slug")check(v===slug,"Property mismatch.",403);
        rows=rows.filter(r=>String(r[k])===String(v));return this;
      },
      limit(n){rows=rows.slice(0,n);return this;},
      maybeSingle(){return {data:rows[0]||null};},
      then(ok){ok({data:rows});}
    };
  }};
}
async function quoteGroup(db,c,d,company,write=false) {
  check(c.canBook,"Booking access required.",403);
  const ids=d.rooms.map(r=>r.room);
  check(new Set(ids).size===ids.length,"Select each room once.");
  const rooms=await available(db,c,d.from,d.to,write?ids:null);
  const all=await catalogue(db,c,d);
  const policy=normalizeRoomAdvancePolicy(all.hotel_room_advance_policies[0]);
  const payloads=[],lines=[];
  for(const member of d.rooms){
    const room=rooms.find(r=>String(r.id)===member.room);
    check(room,"A selected room is unavailable. Check availability again.");
    const {adults,children}=member;
    check(adults<=Number(room.max_adults??room.capacity)&&children<=Number(room.max_children??room.capacity)
      &&adults+children<=Number(room.capacity),"Occupancy exceeds capacity in room "+room.room_number+".",400);
    const guest=parse(staffRoomBookingCreateSchema,{roomId:Number(room.id),guestName:member.guest,
      guestPhone:d.phone,checkInDate:d.from,checkOutDate:d.to,adults,children,guestCompanyName:company?.name||"",
      guestGstin:company?.gstin||"",guestPlaceOfSupply:company?.place||"",guestBillingAddress:company?.address||""});
    const totals=await resolveRoomBookingPricing({supabaseClient:priceSource(all,room,c.keys[2]),hotelSlug:c.keys[2],
      room,checkInDate:d.from,checkOutDate:d.to,adults,children,guestPlaceOfSupply:guest.guestPlaceOfSupply});
    buildRoomAdvancePlan({body:{advanceOption:"no_advance"},policy,totalAmount:totals.totalAmount,actorIsManager:c.owner});
    const p={hotel_slug:c.keys[2],room_id:member.room,guest_name:member.guest,guest_phone:d.phone,
      check_in_date:d.from,check_out_date:d.to,adults,children,total_nights:totals.totalNights,
      room_price:totals.roomPrice,tax_amount:totals.taxAmount,discount_amount:totals.discountAmount,
      total_amount:totals.totalAmount,advance_paid:0,balance_amount:totals.totalAmount,booking_status:"confirmed",
      payment_status:"unpaid",booking_source:"staff",created_by_user_id:c.actor,created_by_role:c.owner?"owner":"staff",
      notes:"Group · "+d.name,rate_plan_id:totals.ratePlanId,pricing_snapshot:totals.pricingSnapshot,
      tax_rule_id:totals.taxRuleId,tax_snapshot:{...totals.taxSnapshot,...(company?{billingAddress:company.address}:{})},
      pricing_version:totals.pricingVersion,guest_company_name:guest.guestCompanyName||"",
      guest_gstin:guest.guestGstin||"",guest_place_of_supply:guest.guestPlaceOfSupply||""};
    lines.push({room:String(room.room_number),guest:member.guest,amount:Math.round(p.total_amount*100),
      tax:Math.round(p.tax_amount*100),plan:p.rate_plan_id,rule:p.tax_rule_id});
    payloads.push(p);
  }
  const total=lines.reduce((a,l)=>plus(a,l.amount),0);
  const stamp=hash([c.keys,c.actor,d.name,d.from,d.to,ids,lines,d.company]);
  return {lines,total,stamp,...(write?{payloads}:{})};
}
async function reserve(db,c,d,company,id) {
  const q=await quoteGroup(db,c,d,company,true);
  check(q.stamp===d.stamp,"Rates or room details changed. Review a fresh quote.");
  const bookings=[];
  for(const p of q.payloads){
    const key="group:"+id+":"+p.room_id;
    const payload={...p,idempotency_key:key,request_fingerprint:hash([id,q.stamp,p.room_id])};
    const {rows:[r]}=await db.query(`select public.task6_create_room_booking_atomic($1,$2::jsonb,$3)->'booking'->>'id' as id`,
      [c.keys[2],payload,key]);
    check(r?.id,"Room reservation failed. No rooms saved.");
    bookings.push(r.id);
  }
  return {name:d.name,company:d.company,bookings,from:d.from,to:d.to};
}
module.exports={groupFields,available,quoteGroup,reserve};
