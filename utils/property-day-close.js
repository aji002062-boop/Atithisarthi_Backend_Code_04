"use strict";

const {z} = require("zod");
const {getZonedDateKey,getZonedDayStart,addCalendarDays} = require("./staff-order-trend");
const {appliedOrderTotals} = require("./gateway-order");
const {getTrustedOrderTotal} = require("./food-order-bill");
const {scope,stamp,hash,parse,check,plus,totals,zone,lock,note} = require("./pos-cashier");

const buckets=()=>({...totals(),online:0,other:0});
const count=z.number().int().min(-99999999999).max(99999999999);
const data=z.object({type:z.enum(["food","rooms","combined"]),date:z.string().regex(/^20\d\d-\d\d-\d\d$/)});
const signature=data.extend({stamp,note,stage:z.enum(["daily","night"]),
  actual:z.object(Object.fromEntries(Object.keys(buckets()).map(k=>[k,count]))).strict().optional()}).strict();
const amount=value=>plus(0,Math.round(Number(value)*100));
function method(value) {
  const key=String(value||"").toLowerCase();
  if (key==="cash") return "cash";
  if (/upi|gpay|google pay/.test(key)) return "upi";
  if (/card/.test(key)) return "card";
  if (/bank|neft|rtgs|imps/.test(key)) return "bank";
  return "other";
}
const during=field=>`${field}>=$4 and ${field}<$5`;

// All source rows use one PostgreSQL statement snapshot. A combined checkout
// writes its room portion into payments. Only its food portion is added here.
async function sources(db,ctx,type,date,start,end) {
  const sql=[];
  function rows(key,query) {
    sql.push(`(select coalesce(json_agg(x),'[]') from (${query}) x) as "${key}"`);
  }
  if (type!=="rooms") {
    rows("shifts",`select id,cashier_name,opened_at,closed_at,opening_minor,close_summary
      from public.pos_shifts where ${scope} and opened_at<$5 and (closed_at is null or closed_at>=$4)
      order by opened_at,id`);
    rows("pos",`select order_id::text,paid_at,parts,shift_id from public.pos_collections
      where ${scope} and ${during("paid_at")} order by order_id`);
    rows("legacy",`select id::text,paid_at,totals,payment_method,payment_gateway,
        case when payment_metadata->>'keyId' like 'rzp\\_test\\_%' then 'test'
          when payment_metadata->>'keyId' like 'rzp\\_live\\_%' then 'live' else 'unknown' end as mode
      from public.orders o where ${scope} and ${during("paid_at")} and payment_status in ('paid','refunded')
      and room_service_charge_to_room is not true and not exists (
        select from public.pos_collections p where p.tenant_id=o.tenant_id and p.property_id=o.property_id and p.order_id=o.id)
      order by o.id`);
    rows("outstanding",`select id::text,totals,status from public.orders where ${scope}
      and ${during("created_at")} and payment_status not in ('paid','refunded')
      and room_service_charge_to_room is not true and status not in ('cancelled','payment_failed','payment_pending')
      order by orders.id`);
    rows("refunds",`select order_id::text,amount_minor,mode,coalesce(reviewed_at,created_at) as at
      from public.food_payment_refunds where tenant_id=$1 and property_id=$2 and status='processed'
        and ${during("coalesce(reviewed_at,created_at)")} order by order_id,request_id`);
  }
  if (type!=="food") {
    rows("payments",`select id::text,booking_id::text,paid_at,amount,payment_method,payment_type
      from public.room_booking_payments where ${scope} and payment_status='paid' and ${during("paid_at")}
      order by room_booking_payments.id`);
    rows("roomRefunds",`select id::text,booking_id::text,created_at,amount,payment_method
      from public.room_booking_refunds where ${scope} and status='completed' and ${during("created_at")}
      order by room_booking_refunds.id`);
    rows("stays",`select id::text,room_id::text,check_in_date,check_out_date,booking_status,checked_in_at,checked_out_at,
        balance_amount,total_amount from public.room_bookings where ${scope} and (
          check_in_date=$6 or check_out_date=$6 or (${during("checked_in_at")}) or (${during("checked_out_at")})
          or (checked_in_at<$5 and (checked_out_at is null or checked_out_at>=$5))
          or (check_in_date<=$6 and booking_status in ('checked_in','confirmed','pending')))
        order by room_bookings.id`);
    sql.push(`(select count(*)::int from public.rooms where ${scope} and is_active) as rooms`);
  }
  if (type!=="rooms") rows("foodAtCheckout",`select id::text,booking_id::text,paid_at,food_amount,payment_method
    from public.room_checkout_receipts where ${scope} and payment_status='paid' and food_amount>0
      and ${during("paid_at")} order by room_checkout_receipts.id`);
  return (await db.query("select "+sql.join(", "),[...ctx.keys,start,end,...(type==="food"?[]:[date])])).rows[0];
}

function summarize(raw,start,end,date) {
  const net=buckets(), entries=[], issues=[], shifts=[];
  let gross=0,refunds=0,test=0,offShift=0,unpaid=0;
  function record(source,id,at,key,value,reference="",shift=null) {
    check(Object.hasOwn(net,key) && Number.isSafeInteger(value),"Unexpected payment data. Review the source.");
    if (key==="other") issues.push(source+" #"+id+" · verify payment method");
    net[key]=plus(net[key],value);
    if (value>=0) gross=plus(gross,value);
    else refunds=plus(refunds,-value);
    entries.push({source,id,at,key,value,reference,shift});
  }
  for (const row of raw.pos||[]) for (const p of row.parts) {
    if (!row.shift_id) offShift=plus(offShift,p.amount);
    record("POS",row.order_id,row.paid_at,p.method,p.amount,p.reference,row.shift_id);
  }
  for (const o of raw.legacy||[]) {
    const total=getTrustedOrderTotal(appliedOrderTotals(o.totals));
    if (total===null) { issues.push("Order #"+o.id+" · missing total"); continue; }
    const gateway=!!o.payment_gateway;
    if (gateway && o.mode==="test") { test=plus(test,amount(total)); continue; }
    // COD is a quoted method. A legacy paid flag alone cannot prove cash in a drawer.
    record(gateway?"Gateway":"Legacy",o.id,o.paid_at,
      gateway?(o.mode==="live"?"online":"other"):method(o.payment_method),amount(total));
  }
  for (const r of raw.refunds||[]) {
    if (r.mode==="TEST") test=plus(test,-Number(r.amount_minor));
    else record("Online refund",r.order_id,r.at,"online",-Number(r.amount_minor));
  }
  for (const o of raw.outstanding||[]) {
    const due=getTrustedOrderTotal(o.totals);
    if (due!==null) unpaid=plus(unpaid,amount(due));
    issues.push("Order #"+o.id+" · unpaid"+(due===null?" · missing total":""));
  }
  if (offShift) issues.push("POS receipts recorded outside a shift");
  for (const s of raw.shifts||[]) {
    const c=s.close_summary;
    shifts.push({id:s.id,cashier:s.cashier_name,opened:s.opened_at,closed:s.closed_at,
      opening:Number(s.opening_minor),expected:c?.expected,counted:c?.counted,variance:c?.variance,
      note:c?.note,closedBy:c?.closedBy});
    if (c?.variance) issues.push(s.cashier_name+" · cash difference");
  }
  for (const p of raw.payments||[]) record(p.payment_type||"Room",p.booking_id,p.paid_at,method(p.payment_method),amount(p.amount));
  for (const p of raw.foodAtCheckout||[]) record("Room food",p.booking_id,p.paid_at,method(p.payment_method),amount(p.food_amount));
  for (const p of raw.roomRefunds||[]) record("Room refund",p.booking_id,p.created_at,method(p.payment_method),-amount(p.amount));
  const stay=raw.stays ? audit(raw.stays,raw.rooms,start,end,date) : null;
  if (stay) issues.push(...stay.issues);
  return {gross,refunds,total:plus(gross,-refunds),net,test,unpaid,offShift,entries,issues,shifts,stay};
}

function audit(rows,rooms,start,end,date) {
  const nights=new Set(),issues=[];
  let arrivals=0,departures=0,inHouseDue=0,noShows=0,scheduledArrivals=0,scheduledDepartures=0;
  const within=time=>time && new Date(time)>=start && new Date(time)<end;
  for (const b of rows) {
    const status=b.booking_status, label="Booking #"+b.id+" · ";
    if (status==="cancelled") continue;
    if (b.check_in_date===date) scheduledArrivals++;
    if (b.check_out_date===date) scheduledDepartures++;
    if (status==="no_show" && b.check_in_date===date) noShows++;
    if (within(b.checked_in_at)) arrivals++;
    if (within(b.checked_out_at)) departures++;
    if (b.checked_in_at && new Date(b.checked_in_at)<end && (!b.checked_out_at||new Date(b.checked_out_at)>=end)) {
      if (nights.has(b.room_id)) issues.push(label+"check overlapping stays");
      nights.add(b.room_id);
      if (status==="checked_in") inHouseDue=plus(inHouseDue,amount(b.balance_amount));
    }
    if (["confirmed","pending"].includes(status) && b.check_in_date<=date) issues.push(label+"arrival pending");
    if (status==="checked_in" && b.check_out_date<=date) issues.push(label+"departure overdue");
    if (status==="checked_out" && Number(b.balance_amount)>0) issues.push(label+"checkout balance outstanding");
  }
  return {rooms,occupied:nights.size,scheduledArrivals,scheduledDepartures,arrivals,departures,noShows,inHouseDue,issues};
}

async function day(db,ctx,input,write=false) {
  const timezone=zone(),today=getZonedDateKey(new Date(),timezone);
  const value=parse(write?signature:data.strict(),{date:today,...input});
  const {type,date}=value;
  check(date===addCalendarDays(date,0) && date<=today,"Choose a valid date up to today.",400);
  check(ctx.types.includes(type) && (!write || ctx.owner),"Report access required.",403);
  if (write) await lock(db,ctx.keys);
  const start=getZonedDayStart(date,timezone),end=getZonedDayStart(addCalendarDays(date,1),timezone);
  const raw=await sources(db,ctx,type,date,start,end);
  const result=summarize(raw,start,end,date);
  const digest=hash([timezone,type,date,raw]);
  const args=[...ctx.keys,date,type];
  const history=(await db.query(`select stage,revision,actor_name as "by",signed_at as at,
    source_hash as digest,summary-'report' as details,summary->'report'->'net' as net,
    summary->'report'->'stay' as stay,summary->'report'->'issues' as issues
    from public.property_day_closes where ${scope} and business_date=$4 and report_type=$5
    order by signed_at desc,revision desc`,args)).rows;
  const daily=history.find(h=>h.stage==="daily"),night=history.find(h=>h.stage==="night");
  const open=result.shifts.some(s=>!s.closed);
  const stale=daily && daily.digest!==digest;
  const stage=!daily || stale ? "daily" : type!=="food" && (!night || night.digest!==digest ||
    night.details.dailyRevision!==daily.revision) ? "night" : null;
  const blocked=open?"Close the open POS shifts first.":stage==="night" && date===today?
    "Night audit is available after local midnight.":"";
  const current=hash([digest,daily?.revision,night?.revision]);
  if (write) {
    const key=hash([ctx.actor,value]);
    if (history.some(h=>h.details.signature===key)) return {saved:true,replay:true};
    check(!blocked,blocked);
    check(value.stamp===current && value.stage===stage,"Report changed. Refresh before signing.");
    check((stage==="daily")===!!value.actual,"Enter verified totals for each payment method.",400);
    const diff={};
    if (value.actual) for (const k in result.net) diff[k]=value.actual[k]-result.net[k];
    check(value.note || (!result.issues.length && !Object.values(diff).some(Boolean) && !stale),
      "Explain differences, exceptions or revised totals before signing.",400);
    const summary={signature:key,report:result,timezone,actual:value.actual,diff,note:value.note,
      dailyRevision:stage==="night"?daily.revision:undefined};
    const revision=((stage==="daily"?daily:night)?.revision||0)+1;
    await db.query(`insert into public.property_day_closes
      (tenant_id,property_id,hotel_slug,business_date,report_type,stage,revision,source_hash,actor_id,actor_name,summary)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,[...args,stage,revision,digest,ctx.actor,ctx.name,summary]);
    return {saved:true,revision};
  }
  return {date,today,timezone,type,result,history,stage,blocked,stale:!!stale,stamp:current,owner:ctx.owner};
}
module.exports={day,summarize,audit};
