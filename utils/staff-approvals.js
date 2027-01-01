"use strict";
const {z}=require("zod");
const {check,hash,scope,minor}=require("./pos-cashier");
const {percentageMinor,decimalToScaledInteger,scaledIntegerToNumber,MONEY_SCALE}=require("./exact-money");
const {post,readInput}=require("./property-journal");
const {books}=require("./operations-books");
const {person,ref,reason}=require("./staff-payroll");
const request=z.discriminatedUnion("kind",[
  z.object({kind:z.literal("expense"),amount:minor.positive(),category:reason,
    method:z.enum(["cash","upi","card","bank","petty"]),note:reason}).strict(),
  ...["cancel","discount","complimentary"].map(kind=>z.object({
    kind:z.literal(kind),order:person,note:reason,...(kind==="discount"?{amount:minor.positive()}:{})
  }).strict())
]);
const decision={entry:ref,decision:z.enum(["approved","rejected","withdrawn"]),note:reason};
const defaults={cancel:false,discount:false,limit:0,complimentary:false,expense:false,summary:false,
  time:"07:00",email:false,whatsapp:false};
async function settings(db,c) {
  const {rows}=await db.query(`select id,actor,details from public.staff_day_log where ${scope}
    and staff=0 and action='policy' order by seq desc limit 1`,c.keys);
  return rows[0]?{...rows[0].details,version:rows[0].id,owner:rows[0].actor}:{...defaults,version:null};
}
function kinds(c,p) {
  const order=c.pos&&(c.owner||c.rights.includes("orders"));
  return ["expense","cancel","discount","complimentary"].filter(key=>p[key]&&(
    key==="expense" ? c.food||c.rooms : order && (c.owner ||
    (key==="cancel"?c.rights.includes("cancel"):c.rights.includes("bill")||c.rights.includes("take")))));
}
const cents=v=>decimalToScaledInteger(v,MONEY_SCALE);
const units=n=>scaledIntegerToNumber(n,MONEY_SCALE);
function price(o,v) {
  const t=o.totals;
  check(o.order_source==="staff" && t && t.gstPercent!=null && t.subtotal>0 &&
    Object.keys(t).every(k=>["gstPercent","gst","gstPrecision","subtotal","normalTotal","total","additionRounds","deliveryCharge"].includes(k)) &&
    !Number(t.deliveryCharge),"Use an unadjusted staff POS order with a stored tax rate.");
  const base=cents(t.subtotal),precision=t.gstPrecision===2?2:0;
  const tax=percentageMinor(base,t.gstPercent,precision);
  check(cents(t.gst)===tax && [t.normalTotal,t.total].filter(x=>x!=null).every(x=>cents(x)===base+tax),
    "The original totals need review.");
  const discount=v.kind==="complimentary"?base:BigInt(v.amount);
  check(v.kind==="complimentary"||discount<base,"Use a discount below the subtotal or request complimentary food.",400);
  const gst=percentageMinor(base-discount,t.gstPercent,precision);
  const total=units(base-discount+gst);
  return {...t,discount:units(discount),gst:units(gst),normalTotal:total,total};
}
async function prepare(db,c,v) {
  if(v.kind==="expense")return v;
  const o=(await db.query(`select * from public.orders where ${scope} and id=$4 for update`,[...c.keys,v.order])).rows[0];
  check(o&&["new","confirmed","preparing","completed"].includes(o.status)&&o.payment_status==="unpaid"&&
    !o.room_service_charge_to_room&&!o.room_booking_id&&!o.payment_gateway&&!o.gateway_order_id&&!o.gateway_payment_id&&
    !o.payment_verified_at&&!o.paid_at&&!o.billed_at&&!o.bill_number&&o.billing_status!=="billed"&&
    !Number(o.payment_amount)&&(v.kind==="cancel"||!o.totals?.approvalId),"Choose an open, unpaid, unbilled manual order from this property.");
  if(v.kind==="cancel")check(o.status!=="completed"&&!["ready","served","cancelled"].includes(o.kitchen_status),
    "The kitchen stage no longer permits cancellation.");
  const totals=v.kind==="cancel"?null:price(o,v);
  return {...v,stamp:hash([o.order_version,o.items,o.totals,o.status,o.kitchen_status]),
    original:o.totals?.total??o.totals?.normalTotal,totals};
}
async function apply(db,c,entry,v) {
  if(v.kind==="expense") {
    const input=readInput({...v,id:entry});
    await post(db,c,input,async d=>(await books(db,c,{})).prepare("expense",d));
    return;
  }
  const current=await prepare(db,c,v);
  check(current.stamp===v.stamp,"Order changed. Reject this request and review the new order.");
  const cancel=v.kind==="cancel";
  const change=cancel?"status='cancelled',kitchen_status='cancelled'":"totals=$5::jsonb";
  const args=[...c.keys,v.order];
  if(!cancel)args.push({...current.totals,approvalId:entry});
  const result=await db.query(`update public.orders set ${change},order_version=coalesce(order_version,1)+1
    where ${scope} and id=$4`,args);
  check(result.rowCount===1,"The order is no longer available.");
}
async function submit(db,c,p,v) {
  const {kind,order}=v.request;
  check(kinds(c,p).includes(kind),"This request is not enabled for your account.",403);
  const details=await prepare(db,c,v.request);
  // The per-order discount is single-use, including amounts within the cashier allowance.
  const automatic=c.owner||kind==="discount"&&c.rights.includes("bill")&&details.amount<=p.limit;
  const inserted=await db.query(`insert into public.staff_approvals
    (tenant_id,property_id,hotel_slug,id,staff,requester,kind,order_id,details,decision,reviewed,reason)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,case when $10::text is not null then clock_timestamp() end,$11)
    on conflict do nothing`,[...c.keys,v.id,c.actor,c.name,kind,order||null,details,
      automatic?"approved":null,automatic?(c.owner?"Owner action":"Within owner limit"):null]);
  check(inserted.rowCount,"This order already has a pending request.");
  if(automatic)await apply(db,c,v.id,details);
  return {details:{kind,automatic}};
}
async function decide(db,c,p,v) {
  const args=[...c.keys,v.entry];
  const row=(await db.query(`select staff,kind,details from public.staff_approvals
    where ${scope} and id=$4 and decision is null for update`,args)).rows[0];
  check(row,"Request unavailable or already decided.");
  check(v.decision==="withdrawn"?String(row.staff)===c.actor:c.owner&&String(row.staff)!==c.actor,
    "Only another owner can decide this request.",403);
  if(v.decision==="approved"){
    check(kinds(c,p).includes(row.kind),"Approval is disabled for this action.",403);
    await apply(db,c,v.entry,row.details);
  }
  await db.query(`update public.staff_approvals set decision=$5,reviewed=clock_timestamp(),reason=$6,reviewer=$7
    where ${scope} and id=$4`,[...args,v.decision,v.note,c.actor]);
  return {details:{entry:v.entry,decision:v.decision}};
}
async function queue(db,c) {
  const args=[...c.keys,c.owner,c.actor];
  const where=`${scope} and ($4 or staff=$5)`;
  const {rows}=await db.query(`select id,requester,staff=$5 as mine,kind,created,decision,reason,reviewed,
    details-'stamp' as details from public.staff_approvals where ${where}
    order by (decision is null) desc,coalesce(reviewed,created) desc limit 100`,args);
  return rows.map(row=>{
    if(!c.owner&&!c.rights.includes("bill")) {
      delete row.details.original;
      delete row.details.totals;
    }
    return row;
  });
}
module.exports={settings,kinds,submit,decide,request,decision,queue,price};
