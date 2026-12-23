"use strict";

const {z}=require("zod");
const bcrypt=require("bcryptjs");
const {ownerProof}=require("./pos-adjustments");
const {scope,stamp,hash,parse,check,lock}=require("./pos-cashier");

const selection=z.object({
  requestId:z.string().uuid(),
  reason:z.string().trim().min(8).max(300).regex(/^[^\x00-\x1f\x7f]+$/),
  items:z.array(z.object({id:z.string().regex(/^[1-9]\d{0,17}$/),stamp}).strict()).min(1).max(20)
    .refine(items=>new Set(items.map(i=>i.id)).size===items.length),
  currentPin:z.string().regex(/^\d{4,12}$/)
}).strict();

function authorize(ctx) {
  check(ctx.owner,"Only the owner can release historical tables.",403);
}

// Never infer collection, service or an invoice from a closed table. Only standalone
// pre-snapshot staff tickets with dated payment evidence can be reviewed here.
async function candidates(db,ctx,ids=null,writing=false) {
  authorize(ctx);
  const {rows}=await db.query(`select o.id::text as id,o.table_number as "table",o.restaurant_table_id,
      o.status,o.kitchen_status as kitchen,o.created_at as created,o.paid_at as "paidAt",
      coalesce(o.order_version,1) as version,o.totals,o.items
    from public.orders o where ${scope} and ($4::bigint[] is null or o.id=any($4))
      and o.created_at < now()-interval '30 days' and o.paid_at between o.created_at and now()
      and o.status in ('new','confirmed','preparing','completed') and o.kitchen_status<>'cancelled'
      and o.order_type='dine-in' and o.order_source='staff' and o.payment_method='COD'
      and o.parent_order_id is null and o.payment_status='paid' and o.billing_status='not_billed'
      and o.bill_number is null and o.billed_at is null and o.financial_snapshot_version is null
      and o.creation_idempotency_key is null and o.billing_idempotency_key is null
      and o.payment_gateway is null and o.gateway_payment_id is null and o.gateway_order_id is null
      and o.payment_verified_at is null and coalesce(o.payment_metadata,'{}'::jsonb)='{}'::jsonb
      and o.room_booking_id is null and o.room_id is null and o.room_service_charge_to_room is not true
      and public.task6_order_snapshot_valid(o.items,o.totals)
      and exists(select from public.restaurant_tables t where t.tenant_id=o.tenant_id and t.property_id=o.property_id
        and t.hotel_slug=o.hotel_slug and t.id=o.restaurant_table_id and t.table_code=o.table_number and t.is_active)
      and not exists(select from public.orders a where a.hotel_slug=o.hotel_slug and a.parent_order_id=o.id::text)
      and not exists(select from public.order_rounds r where r.hotel_slug=o.hotel_slug and r.order_id=o.id::text)
      and not exists(select from public.food_order_bill_snapshots b where b.hotel_slug=o.hotel_slug and b.order_id=o.id::text)
      and not exists(select from public.pos_collections p where p.hotel_slug=o.hotel_slug and p.order_id=o.id)
      and not exists(select from public.qr_order_submissions q where q.hotel_slug=o.hotel_slug and q.order_id=o.id::text)
      and not exists(select from public.orders a where a.hotel_slug=o.hotel_slug and a.id<>o.id
        and lower(btrim(a.table_number))=lower(btrim(o.table_number)) and a.order_type='dine-in'
        and a.parent_order_id is null and public.is_dine_in_order_open(a.status,a.kitchen_status,a.payment_status,a.billing_status))
    order by o.id limit 20 ${writing?"for update of o":""}`,[...ctx.keys,ids]);
  return rows.map(row=>({
    id:row.id,table:row.table,created:row.created,paidAt:row.paidAt,status:row.status,kitchen:row.kitchen,
    amount:Math.round(Number(row.totals.total)*100),version:row.version,stamp:hash([ctx.keys,ctx.actor,row])
  })).filter(r=>Number.isSafeInteger(r.amount)&&r.amount>0);
}

async function close(db,ctx,body) {
  authorize(ctx);
  const {currentPin,...value}=parse(selection,body);
  const proof=await ownerProof(db,ctx);
  check(await bcrypt.compare(currentPin,proof),"Owner PIN not accepted.",403);
  await lock(db,ctx.keys);
  check(proof===await ownerProof(db,ctx,true),"Owner credentials changed. Sign in again.",403);

  const {items,requestId,reason}=value;
  const digest=hash([ctx.actor,value]);
  const {rows:prior}=await db.query(`select request_hash,order_id::text as id from public.pos_legacy_closures
    where ${scope} and request_id=$4 order by order_id`,[...ctx.keys,requestId]);
  if(prior.length) {
    check(prior.length===items.length && prior.every(r=>r.request_hash===digest),"Request already used. Review the tables again.");
    return {closed:prior.map(r=>r.id),replay:true};
  }
  const ids=items.map(i=>i.id);
  const changed="Orders changed or are no longer eligible. Review the tables again.";
  const preview=await candidates(db,ctx,ids);
  check(preview.length===ids.length,changed);
  for(const table of preview.map(r=>r.table).sort()) {
    await db.query("select pg_advisory_xact_lock(hashtext(lower(btrim($1))),hashtext(lower(btrim($2))))",[ctx.keys[2],table]);
  }
  const rows=await candidates(db,ctx,ids,true);
  check(rows.length===ids.length && rows.every(r=>items.some(i=>i.id===r.id && i.stamp===r.stamp)),changed);
  for(const row of rows) {
    await db.query(`insert into public.pos_legacy_closures
      (tenant_id,property_id,hotel_slug,order_id,request_id,actor_id,table_number,prior_status,prior_kitchen,
        prior_version,amount_minor,reason,request_hash) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [...ctx.keys,row.id,requestId,ctx.actor,row.table,row.status,row.kitchen,row.version,row.amount,reason,digest]);
    const updated=await db.query(`update public.orders set status='legacy_closed',order_version=coalesce(order_version,1)+1
      where ${scope} and id=$4 and coalesce(order_version,1)=$5`,[...ctx.keys,row.id,row.version]);
    check(updated.rowCount===1,changed);
    const {rows:[result]}=await db.query("select public.get_staff_active_table_order($1,$2) is null as free",[ctx.keys[2],row.table]);
    check(result.free,changed);
  }
  return {closed:rows.map(r=>r.id),replay:false};
}
module.exports={list:candidates,close};
