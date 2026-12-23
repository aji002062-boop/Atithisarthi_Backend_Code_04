"use strict";

const {z}=require("zod");
const bcrypt=require("bcryptjs");
const {scope,check,parse,lock,hash,tenderParts,allocate}=require("./pos-cashier");

const fields={
  requestId:z.string().uuid(),revision:z.number().int().min(0).max(2147483646),
  reason:z.string().trim().min(4).max(300).regex(/^[^<>\x00-\x1f]*$/),
  currentPin:z.string().regex(/^\d{4,12}$/)
};
const input=z.discriminatedUnion("action",[
  z.object({...fields,action:z.literal("correct"),parts:tenderParts}).strict(),
  z.object({...fields,action:z.literal("reverse")}).strict()
]);

async function receipt(db,ctx,id) {
  check(/^[1-9]\d{0,17}$/.test(id),"Invalid order number.",400);
  const {rows:[row]}=await db.query(`select paid_at,amount_minor,parts,shift_id is not null as tracked,
    exists(select from public.pos_shifts s where s.id=c.shift_id and s.tenant_id=c.tenant_id
      and s.property_id=c.property_id and s.closed_at is not null) as closed,
    coalesce((select json_agg(json_build_object('requestId',request_id,'at',recorded_at,'revision',revision,
        'action',action,'by',actor_name,'reason',reason,'before',before_parts,'after',after_parts) order by revision desc)
      from public.pos_tender_corrections a where a.tenant_id=c.tenant_id and a.property_id=c.property_id
        and a.hotel_slug=c.hotel_slug and a.order_id=c.order_id),'[]') as history
    from public.pos_collections c where ${scope} and order_id=$4`,[...ctx.keys,id]);
  if (!row) return null;
  const latest=row.history[0];
  const base={paid_at:row.paid_at,tracked:row.tracked,parts:latest?.after||row.parts,revision:latest?.revision||0};
  return ctx.owner?{...base,total:Number(row.amount_minor),closed:row.closed,original:row.parts,history:row.history}:base;
}

async function ownerProof(db,ctx,confirm=false) {
  const {rows:[user]}=await db.query(`select pin_hash from public.hotel_staff_access where ${scope}
    and id=$4 and role='owner' and is_active ${confirm?"for share":""}`,[...ctx.keys,ctx.actor]);
  check(user?.pin_hash,"Active owner required.",403);
  return user.pin_hash;
}
function sameAllocation(a,b) {
  const canonical=parts=>parts.map(p=>[p.method,p.amount,p.reference||""]).sort((x,y)=>x[0].localeCompare(y[0]));
  return JSON.stringify(canonical(a))===JSON.stringify(canonical(b));
}

// A correction changes the recorded method only. It cannot create, unpay or refund an order.
async function adjust(db,ctx,id,body) {
  check(ctx.owner,"Only the owner can correct receipts.",403);
  check(/^[1-9]\d{0,17}$/.test(id),"Invalid order number.",400);
  const {currentPin,...value}=parse(input,body);
  const proof=await ownerProof(db,ctx);
  check(await bcrypt.compare(currentPin,proof),"Owner PIN not accepted.",403);
  await lock(db,ctx.keys);
  check(proof===await ownerProof(db,ctx,true),"Owner credentials changed. Sign in again.",403);
  const digest=hash([ctx.actor,id,value]);
  const {rows:[prior]}=await db.query(`select request_hash from public.pos_tender_corrections
    where ${scope} and request_id=$4`,[...ctx.keys,value.requestId]);
  const old=await receipt(db,ctx,id);
  check(old,"Manual POS receipt not found.",404);
  if (prior) {
    check(prior.request_hash===digest,"Request already used. Reload the receipt.");
    return old;
  }
  check(old.revision===value.revision,"Receipt changed. Reopen and review the latest allocation.");
  const {rows:[order]}=await db.query(`select id from public.orders where ${scope} and id=$4
    and payment_status='paid' and status not in ('cancelled','payment_pending','payment_failed')
    and nullif(payment_gateway,'') is null and room_service_charge_to_room is not true for update`,[...ctx.keys,id]);
  check(order,"This order is no longer eligible for POS correction.");
  const reverse=value.action==="reverse";
  if (reverse) check(old.history[0]?.action==="correct","Only the last correction can be reversed.");
  const parts=reverse?old.history[0].before:value.parts;
  allocate([{amount:old.total}],parts);
  check(!sameAllocation(old.parts,parts),"Enter a different method, amount split or payment reference.",400);
  await db.query(`insert into public.pos_tender_corrections
    (tenant_id,property_id,hotel_slug,order_id,revision,request_id,request_hash,action,actor_id,actor_name,
     reason,before_parts,after_parts) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb)`,
    [...ctx.keys,id,old.revision+1,value.requestId,digest,value.action,ctx.actor,ctx.name,value.reason,
      JSON.stringify(old.parts),JSON.stringify(parts)]);
  return receipt(db,ctx,id);
}
module.exports={adjust,receipt,ownerProof};
