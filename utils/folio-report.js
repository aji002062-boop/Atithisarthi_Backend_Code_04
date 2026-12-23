"use strict";
const {scope,plus}=require("./pos-cashier");
// Room shares already have individual booking payment records. Count only the
// remaining components on the receipt date, including advances for functions.
const tenders=`select e.id::text,e.recorded_at as at,e.details->>'reference' reference,
  e.details->>'method' method,x->>'kind' label,x->>'key' part,
  (case when e.kind='reversal' then -1 else 1 end)*(x->>'amount')::bigint amount
  from public.stay_folio_events e cross join lateral jsonb_array_elements(
    case when e.kind='reversal' then jsonb_build_array(e.details) else e.details->'lines' end) x
  where ${scope} and e.kind in ('receipt','reversal') and x->>'kind' in ('Laundry','Minibar','Banquet')
    and e.recorded_at>=$4 and e.recorded_at<$5 order by e.seq,x->>'key'`;

// Recognition is independent of deposits and collections. Show credit on
// its own business date instead of removing the original sale.
function sales(during) {
  return `select s.id::text,coalesce(e.recorded_at,s.recorded_at) as at,
      coalesce(s.details->>'type','Banquet') as label,
      case when s.kind='service' then (s.details->>'qty')::bigint*(s.details->>'rate')::bigint
      else (s.details->>'people')::bigint*(s.details->>'rate')::bigint+(s.details->>'fixed')::bigint end as gross,
      (s.details->>'tax')::bigint tax
    from public.stay_folio_events s
    left join public.stay_folio_events e on e.tenant_id=s.tenant_id and e.property_id=s.property_id
      and e.hotel_slug=s.hotel_slug and e.subject=s.id::text
      and ((e.kind='stage' and e.details->>'stage'='completed') or e.kind='delivery')
    where s.tenant_id=$1 and s.property_id=$2 and s.hotel_slug=$3
      and s.kind in ('service','event') and (s.details->>'type'='Minibar' or e.id is not null)
      and ${during("coalesce(e.recorded_at,s.recorded_at)")}
      and not exists(select from public.stay_folio_events x where x.tenant_id=s.tenant_id
        and x.property_id=s.property_id and x.hotel_slug=s.hotel_slug and x.kind='cancel' and x.subject=s.id::text)
    union all
    select id::text,recorded_at,details->>'category',-(details->>'gross')::bigint,-(details->>'tax')::bigint
      from public.stay_folio_events where ${scope} and kind='credit' and ${during("recorded_at")}`;
}
function serviceTotals(raw,dateOf) {
  const totals={gross:0,tax:0,received:0},days=new Map();
  const add=(x,key,n)=>{
    const date=dateOf(x.at),row=days.get(date)||{date,gross:0,tax:0,received:0};
    row[key]=plus(row[key],n);totals[key]=plus(totals[key],n);days.set(date,row);
  };
  for(const x of raw.sales||[]){add(x,"gross",Number(x.gross));add(x,"tax",Number(x.tax));}
  for(const x of raw.extras||[])add(x,"received",Number(x.amount));
  const money=r=>({...r,gross:r.gross/100,tax:r.tax/100,net:(r.gross-r.tax)/100,received:r.received/100});
  return {...money(totals),daily:[...days.values()].sort((a,b)=>a.date.localeCompare(b.date)).map(money)};
}
module.exports={sales,tenders,serviceTotals};
