"use strict";
const {check,scope}=require("./pos-cashier");
const {kitchen,digest}=require("./thermal-slips");

// Read committed KDS records. No writes in the order transaction, no replays of
// historical sales. Keep watching dispatched tickets for changes/cancellations.
const tickets=`
 with recent as (
   select id,table_number,room_number,order_entry_type,status,kitchen_status,items,note,
     order_source,creation_idempotency_key,created_at,payment_verified_at
   from public.orders where ${scope} and
   (case when $4::bigint is not null then id=$4 else
    created_at>now()-interval '15 minutes' or payment_verified_at>now()-interval '15 minutes' or id in (
      select order_id from public.thermal_jobs where ${scope} and route='kitchen'
       and order_id is not null and created_at>now()-interval '24 hours' and state<>'skipped' and kind<>'CANCEL'
      union select order_id::bigint from public.order_rounds where ${scope}
       and order_id ~ '^[0-9]+$' and created_at>now()-interval '15 minutes'
    ) end)
 ), batches as (
   select o.id,o.table_number,o.room_number,o.order_entry_type,o.status,
     coalesce(r.sequence_number,1) seq,coalesce(r.source,o.order_source) source,
     coalesce(r.status,o.kitchen_status,'new') stage, coalesce(r.items,o.items) items,
     case when r.id is null and o.items @? '$[*].qrSubmissionReference' then
       array(select distinct line->>'qrSubmissionReference'
         from public.order_rounds q cross join lateral
           jsonb_array_elements(case when jsonb_typeof(q.items)='array' then q.items else '[]'::jsonb end) lines(line)
         where ${scope} and q.order_id=o.id::text and q.sequence_number>1
           and line->>'qrSubmissionReference' is not null)
     end as qr_additions,
     case when r.id is null then o.note else r.note end note,
     case when r.id is not null then r.created_at else greatest(o.created_at,o.payment_verified_at) end opened,
     (r.id is null and coalesce(o.creation_idempotency_key,'') like 'offline:%') as offline
   from recent o cross join lateral (
     select id,sequence_number,status,source,items,note,created_at from public.order_rounds
      where ${scope} and order_id=o.id::text and sequence_number>1
     union all select null,null,null,null,null,null,null
   ) r
 )
 select b.*,j.id prev_id,j.state,j.fingerprint,j.slip,j.kind,j.created_at prior_at,
   (opened >= greatest($5::timestamptz,now()-interval '15 minutes')) fresh
 from batches b left join lateral (
   select id,state,fingerprint,slip,kind,created_at from public.thermal_jobs where ${scope}
    and ticket='KOT-'||b.id::text||'-'||case when b.seq<10 then '0' else '' end||b.seq::text
    order by serial_no desc limit 1
 ) j on true
 where ($4 is not null and b.seq=$6::integer) or ($4 is null and
   (j.id is null and opened >= greatest($5::timestamptz,now()-interval '15 minutes') or
   (j.id is not null and j.created_at>now()-interval '24 hours' and j.state<>'skipped'
    and j.kind<>'CANCEL' and (b.stage<>'served' or b.status='cancelled' or j.state='waiting'))))
 order by opened,b.id,seq`;

function previous(row){return row.prev_id?{id:row.prev_id,state:row.state,slip:row.slip,fingerprint:row.fingerprint,kind:row.kind}:null;}
async function one(db,keys,id,round){
  const row=(await db.query(tickets,[...keys,id,null,round])).rows[0];
  const prev=row && previous(row);
  const job=kitchen(row,prev);
  check(job,"This ticket is unavailable or waiting for payment.",404);
  return {job,prev,row};
}
async function skip(db,keys,id){
  await db.query(`update public.thermal_jobs set state='skipped',updated_at=now()
    where ${scope} and id=$4 and state in ('waiting','failed')`,[...keys,id]);
}
// All producers and consumers take the per-hotel station row lock first.
async function enqueue(db,keys,job,actor,prev) {
  if(prev?.fingerprint===job.fingerprint)return {id:prev.id,state:prev.state,duplicate:true};
  if(prev)await skip(db,keys,prev.id);
  const {ticket,orderId,seq,fingerprint,route,kind,slip}=job;
  return (await db.query(`insert into public.thermal_jobs
    (tenant_id,property_id,hotel_slug,ticket,order_id,round_no,fingerprint,route,kind,slip,actor_id)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id,state`,
    [...keys,ticket,orderId,seq,fingerprint,route,kind,slip,actor])).rows[0];
}
const closed=row=>row.stage==="served" || (row.seq==1 && row.status==="completed");
async function discover(db,keys,station) {
  const opts=station.settings;
  if(!opts.kitchen || !station.enabled_since || !opts.sources?.length)return;
  const {rows}=await db.query(tickets,[...keys,null,station.enabled_since,null]);
  for(const row of rows){
    const prev=previous(row);
    if(prev?.state==="skipped" || prev?.kind==="CANCEL")continue;
    if(!opts.sources.includes(row.source) || (!prev && (!row.fresh || row.offline)))continue;
    const job=kitchen(row,prev);
    if(!job || (closed(row) && job.kind!=="CANCEL")){
      if(prev?.state==="waiting")await skip(db,keys,prev.id);
      continue;
    }
    if(job.kind==="CANCEL" && !prev && !row.fresh)continue;
    if(prev?.fingerprint!==job.fingerprint)await enqueue(db,keys,job,null,prev);
  }
}
function printer(station,route){
  const name=station.settings[route];
  return !!name && station.printers.some(p=>p.name===name && p.ready);
}
async function dispatch(db,keys,station,report) {
  if(report){
    const result=await db.query(`update public.thermal_jobs set state=$6,updated_at=now()
       where ${scope} and id=$4 and attempt=$5 and state in ('sent','uncertain')`,
       [...keys,report.id,report.attempt,report.state]);
    if(!result.rowCount){
      // Repeated acknowledgement after a lost reply never creates another print.
      const same=await db.query(`select 1 from public.thermal_jobs where ${scope} and id=$4 and attempt=$5 and state=$6`,
        [...keys,report.id,report.attempt,report.state]);
      check(same.rowCount,"Check the station queue.",409);
    }
    return {accepted:true};
  }
  await db.query(`update public.thermal_jobs set state=case when state='sent' then 'uncertain' else 'failed' end,updated_at=now()
    where ${scope} and ((state='sent' and updated_at<now()-interval '90 seconds')
       or (state='waiting' and updated_at<now()-interval '10 minutes'))`,keys);
  if(!station.last_seen || Date.now()-new Date(station.last_seen).getTime()>60000 || Math.random()<0.001)
    await db.query(`delete from public.thermal_jobs where ${scope} and created_at<now()-interval '7 days'`,keys);
  await discover(db,keys,station);
  const ready=["kitchen","counter"].filter(route=>printer(station,route));
  if(!ready.length)return {};
  const next=(await db.query(`select * from public.thermal_jobs where ${scope} and state='waiting'
    and route=any($4::text[]) order by serial_no limit 1`,[...keys,ready])).rows[0];
  if(!next)return {};
  if(next.route==="kitchen" && next.order_id){
    const row=(await db.query(tickets,[...keys,next.order_id,null,next.round_no])).rows[0];
    const current=kitchen(row,row && previous(row));
    if(!current || current.fingerprint!==next.fingerprint || (closed(row) && next.kind!=="CANCEL")){
      await skip(db,keys,next.id);
      return {};
    }
  }
  const {rows:[claim]}=await db.query(`update public.thermal_jobs set state='sent',attempt=gen_random_uuid(),
    attempts=attempts+1,updated_at=now() where ${scope} and id=$4 and state='waiting' returning attempt`,[...keys,next.id]);
  if(!claim)return {};
  const time=new Date(next.created_at).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"});
  return {job:{id:next.id,attempt:claim.attempt,printer:station.settings[next.route],
    width:station.settings[next.route+"Width"],lines:[...next.slip.lines,time+" IST"]}};
}
function example(route){
  return {route,ticket:"Test-"+route,kind:"TEST",fingerprint:digest([route,Date.now()]),seq:null,orderId:null,
    slip:{lines:["ServeHotels",route==="kitchen"?"KITCHEN TEST":"COUNTER TEST","TEST ONLY - DO NOT PREPARE",
      "---","2 x Masala Tea","1 x Grilled vegetable sandwich"," > No onion","---","No order or payment"]}};
}
module.exports={one,enqueue,dispatch,printer,example};
