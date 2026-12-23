"use strict";
const {check,plus,scope,zone}=require("./pos-cashier");
const {buildTotals}=require("./food-order-bill");
const {appliedOrderTotals}=require("./gateway-order");
const {stayAmounts}=require("./business-registers");
const amount=v=>Math.round(Number(v||0)*100);
function prorate(total,part,all) {
  check([total,part,all].every(Number.isSafeInteger)&&all>0&&part>=0&&total>=0,"Invalid quantity or value.");
  const value=Number((BigInt(total)*BigInt(part)+BigInt(Math.floor(all/2)))/BigInt(all));
  check(Number.isSafeInteger(value),"Amount too large. Use a smaller quantity.");
  return value;
}
function dates(query={}) {
  const timezone=zone();
  const today=new Intl.DateTimeFormat("sv-SE",{timeZone:timezone}).format(new Date());
  const from=query.from??today.slice(0,8)+"01",to=query.to??today;
  const valid=d=>typeof d==="string" && /^\d{4}-\d\d-\d\d$/.test(d)&&Number.isFinite(Date.parse(d))&&new Date(d).toISOString().startsWith(d);
  check(valid(from)&&valid(to)&&from<=to&&to<=today&&Date.parse(to)-Date.parse(from)<=365*86400000,
    "Choose a valid period of up to 366 days ending today or earlier.",400);
  return {from,to,today,timezone};
}
function project(events,orders,period,menu=[],summary={}) {
  const date=new Intl.DateTimeFormat("sv-SE",{timeZone:period.timezone});
  const day=v=>date.format(new Date(v));
  const inside=v=>day(v)>=period.from&&day(v)<=period.to;
  const stock=new Map(),people=new Map(),recipes=new Map(),purchases=new Map(),references=new Set();
  const logs=[],unmapped=new Map(),expenses=new Map();
  const pnl={food:0,rooms:Number(summary.rooms||0),services:Number(summary.services||0),refunds:Number(summary.refunds||0),cost:0,waste:0,
    variance:0,expenses:0,missing:0,excluded:0,uncosted:0};
  const voided=new Set(events.filter(e=>e.kind==="void").map(e=>e.details.entry));
  let petty=0,negative=false;
  const items=()=>Array.from(stock.values());
  const master=id=>stock.get(id)||people.get(id);
  const find=(map,id)=>{const x=map.get(id);check(x,"Record no longer available. Refresh.");return x;};
  const key=v=>v.trim().toLowerCase();
  const journalRef=(type,id,ref)=>[type,id,key(ref)].join("|");
  function moneyChange(x,delta) {x.balance=plus(x.balance,delta);}
  function consume(s,n) {
    const cost=prorate(s.cost,Math.abs(n),1000)*Math.sign(n);
    s.onHand=plus(s.onHand,-n);
    if(s.onHand<0) negative=true;
    return cost;
  }
  function order(o) {
    const recognized=o.earned_at&&inside(o.earned_at);
    let cost=0;
    for(const line of Array.isArray(o.items)?o.items:[]) {
      const recipe=recipes.get(String(line.id));
      if(!recipe?.length||!Number.isSafeInteger(line.qty)||line.qty<1) {
        if(recognized) {
          pnl.uncosted++;
          const label=String(line.name||line.id||"Unknown");
          unmapped.set(label,(unmapped.get(label)||0)+1);
        }
        continue;
      }
      for(const part of recipe) {
        const s=find(stock,part.stock),n=line.qty*part.qty;
        const used=consume(s,n);
        cost=plus(cost,used);
        if(inside(o.at)) {s.used=plus(s.used,n);s.consumption=plus(s.consumption,used);}
      }
    }
    if(!recognized) return;
    pnl.cost=plus(pnl.cost,cost);
    let bill;
    try {bill=buildTotals({...o,totals:appliedOrderTotals(o.totals,o)});} catch {pnl.missing++;return;}
    if(!bill.taxes.length&&bill.grandTotal>0) pnl.missing++;
    pnl.food=plus(pnl.food,amount(bill.grandTotal)-bill.taxes.reduce((a,t)=>a+amount(t.amount),0));
  }
  // Replay by creation time. A changed quantity replaces the original usage, cancellations
  // disappear and a later recipe never changes the ingredients for an earlier ticket.
  const timeline=[...events,...orders].sort((a,b)=>new Date(a.at)-new Date(b.at));
  for(const event of timeline) {
    const {id,kind,details:d,actor,at}=event;
    if(!kind) {order(event);continue;}
    const current=inside(at),voidedEntry=voided.has(id);
    let label=d.name||d.category||d.code||"",value=d.amount||0,n=0;
    const target=d.supplier||d.customer;
    const person=people.get(target);
    if(d.ref) references.add(journalRef(kind,kind==="purchase"?d.supplier+"|"+d.stock:target,d.ref));
    if(kind==="stock") {
      stock.set(id,{...d,id,onHand:d.opening,used:0,lost:0,consumption:0});
      n=d.opening;
    } else if(kind==="recipe") {
      recipes.set(d.code,d.lines);
      label=menu.find(m=>m.code===d.code)?.name||d.code;
    } else if(["supplier","customer"].includes(kind)) {
      people.set(id,{...d,id,kind,balance:0});
    } else if(kind==="edit") {
      const x=master(d.entry);
      Object.assign(x,{name:d.name});
      for(const k of ["low","limit","contact"]) if(d[k]!==undefined) x[k]=d[k];
    } else if(kind==="purchase"||kind==="return") {
      const p=kind==="purchase"?{...d,id,returned:0}:find(purchases,d.purchase);
      const s=find(stock,p.stock),vendor=find(people,p.supplier);
      label=vendor.name+" · "+s.name;
      if(kind==="purchase") {
        const available=Math.max(s.onHand,0);
        const total=plus(prorate(s.cost,available,1000),d.amount);
        s.cost=prorate(total,1000,available+d.qty);
        n=d.qty;
        purchases.set(id,p);
      } else {
        const was=p.returned;
        p.returned+=d.qty;
        value=prorate(p.amount,was,p.qty)-prorate(p.amount,p.returned,p.qty);
        n=-d.qty;
        // Credit note uses the original invoice cost. Inventory leaves at moving average.
        if(current) pnl.variance=plus(pnl.variance,prorate(s.cost,d.qty,1000)+value);
      }
      s.onHand=plus(s.onHand,n);
      moneyChange(vendor,value);
    } else if(kind==="waste"||kind==="count") {
      const s=find(stock,d.stock);
      label=s.name;
      n=kind==="count"?d.actual-s.onHand:-d.qty;
      value=consume(s,-n);
      if(current) {
        if(kind==="waste") {pnl.waste=plus(pnl.waste,value);s.lost=plus(s.lost,d.qty);}
        else pnl.variance=plus(pnl.variance,value);
      }
    } else if(person) {
      label=person.name;
      if(["supplierPayment","recovery"].includes(kind)) value=-value;
      if(!voidedEntry) moneyChange(person,value);
    } else if(kind==="float") {
      if(!voidedEntry) petty=plus(petty,value);
    } else if(kind==="expense"&&!voidedEntry) {
      if(d.method==="petty") petty=plus(petty,-value);
      if(current) {
        pnl.expenses=plus(pnl.expenses,value);
        expenses.set(label,plus(expenses.get(label)||0,value));
      }
    }
    if(current) logs.push({id,at,kind,label,actor,value,n,ref:d.ref||"",method:d.method||"",note:d.note||"",
      account:target||purchases.get(d.purchase)?.supplier||null,voided:voidedEntry,
      voidable:!voidedEntry&&["expense","supplierPayment","recovery"].includes(kind)});
  }
  for(const s of items()) {
    s.value=prorate(s.cost,Math.abs(s.onHand),1000)*Math.sign(s.onHand);
  }
  const recipeList=[...recipes].filter(([,lines])=>lines.length).map(([code,lines])=>({
    code,lines,name:menu.find(m=>m.code===code)?.name||code,
    cost:lines.reduce((a,l)=>plus(a,prorate(stock.get(l.stock).cost,l.qty,1000)),0)
  }));
  pnl.excluded=Number(summary.excluded||0);
  pnl.net=[pnl.rooms,pnl.services,-pnl.refunds,-pnl.cost,-pnl.waste,-pnl.variance,-pnl.expenses].reduce(plus,pnl.food);
  function prepare(kind,d) {
    let subject=d.stock||d.supplier||d.customer||d.code||d.entry;
    if(["stock","customer","supplier","edit"].includes(kind)) {
      const old=master(d.entry);
      if(kind==="edit") {
        check(old,"Select an existing record.");
        check(stock.has(d.entry)?d.low!==undefined&&d.limit===undefined&&d.contact===undefined:
          d.low===undefined&&((old.kind==="customer"&&d.limit>=old.balance)||(old.kind==="supplier"&&d.limit===undefined)),
          "Check the fields and outstanding balance.");
      }
      const type=old?.kind|| (old?"stock":kind);
      const peers=type==="stock"?items():[...people.values()].filter(p=>p.kind===type);
      check(!peers.some(s=>s!==old&&key(s.name)===key(d.name)),"That name already exists.");
      if(kind==="stock") prorate(d.cost,d.opening,1000);
    } else if(kind==="recipe") {
      check(menu.some(m=>m.code===d.code),"Select a current menu item.");
      check(new Set(d.lines.map(l=>l.stock)).size===d.lines.length,"Combine repeated ingredients.");
      d.lines.forEach(l=>prorate(find(stock,l.stock).cost,l.qty,1000));
    } else if(kind==="purchase"||kind==="supplierPayment"||kind==="credit"||kind==="recovery") {
      const p=find(people,d.supplier||d.customer);
      check(p.kind===(d.supplier?"supplier":"customer"),"Invalid account type.");
      check(!references.has(journalRef(kind,kind==="purchase"?d.supplier+"|"+d.stock:p.id,d.ref)),
        "Reference already recorded. Check the account history.");
      if(kind==="purchase") {
        find(stock,d.stock);
        const unitCost=prorate(d.amount,1000,d.qty);
        check(unitCost>0&&unitCost<=99999999999,"Unit cost is outside the supported range. Check the unit.");
      } else if(kind==="credit") check(plus(p.balance,d.amount)<=p.limit,"Customer credit limit exceeded.");
      else check(d.amount<=p.balance,"Amount exceeds the outstanding balance.");
      subject=p.id;
    } else if(kind==="return") {
      const p=find(purchases,d.purchase);
      check(d.qty<=p.qty-p.returned&&d.qty<=find(stock,p.stock).onHand,"Return exceeds purchase or available stock.");
      subject=p.supplier;
    } else if(kind==="waste"||kind==="count") {
      const s=find(stock,d.stock);
      if(kind==="waste") check(d.qty<=s.onHand,"Insufficient stock. Check the count.");
    } else if(kind==="expense"&&d.method==="petty") check(d.amount<=petty,"Insufficient petty cash.");
    else if(kind==="void") {
      const row=logs.find(e=>e.id===d.entry);
      check(row?.voidable,"Entry cannot be reversed. Refresh this period.");
      if(row.kind==="recovery") {
        const p=find(people,row.account);
        check(p.balance-row.value<=p.limit,"Increase the credit limit first.");
      }
      d.note=row.label+" · "+d.note;
    }
    return {subject,details:d};
  }
  return {prepare,view:{period,stock:items(),menu,recipes:recipeList,accounts:[...people.values()],
    purchases:[...purchases.values()].filter(p=>p.returned<p.qty).reverse(),petty,pnl,negative,
    expenses:[...expenses],unmapped:[...unmapped],logs:logs.reverse()}};
}

async function books(db,c,query) {
  const period=dates(query), args=[...c.keys,period.from,period.to,period.timezone];
  let journal=(await db.query(`select id,kind,recorded_at at_time,actor_name actor,details from public.property_operations
    where ${scope} and kind not in ('move','split') order by seq`,c.keys)).rows.map(r=>({...r,at:r.at_time}));
  if(!c.food) {
    const allowed=new Set();
    journal=journal.filter(e=>{
      if(!["customer","credit","recovery","float","expense"].includes(e.kind)&&
        !(["edit","void"].includes(e.kind)&&allowed.has(e.details.entry))) return false;
      allowed.add(e.id);
      return true;
    });
  }
  const menu=c.food?(await db.query(`select item_id::text code,name,price from public.menu_items
    where ${scope} and is_archived is not true order by name`,c.keys)).rows:[];
  const first=journal.find(e=>e.kind==="recipe")?.at||null;
  const start="($4::date::timestamp at time zone $6)",end="(($5::date+1)::timestamp at time zone $6)";
  const during=col=>`${col}>=${start} and ${col}<${end}`;
  const earned="least(billed_at,paid_at)";
  const sales=c.food?(await db.query(`select created_at as at,items,totals,payment_method,payment_status,
    payment_gateway,gateway_order_id,gateway_payment_id,payment_verified_at,billed_at,paid_at,billing_status,
    payment_amount,financial_snapshot_version,room_service_charge_to_room,${earned} earned_at
    from public.orders where ${scope}
    and ( (${during(earned)}) or created_at >= $7::timestamptz )
    and status not in ('cancelled','payment_failed','payment_pending','paid_history')
    and kitchen_status is distinct from 'cancelled'
    and ((payment_gateway is null and gateway_order_id is null) or left(payment_metadata->>'keyId',9)='rzp_live_')
    order by created_at,id`,[...args,first])).rows:[];
  const summary=(await db.query(`select ${c.rooms?`
    (select json_agg(stay) from (
      select total_amount,tax_amount,
        (select sum(p.amount) from public.room_booking_payments p where ${scope}
          and p.booking_id=b.id and p.payment_status='paid') paid,
        coalesce((select sum(r.amount) from public.room_booking_refunds r where ${scope}
          and r.booking_id=b.id and r.status='completed'),
          (select sum(p.amount) from public.room_booking_payments p where ${scope}
          and p.booking_id=b.id and p.payment_status='refunded')) credited
      from public.room_bookings b where ${scope} and ${during("checked_out_at")} and booking_status='checked_out'
    ) stay)`:"null"} stays,
    ${c.rooms?`(select coalesce(sum(case when s.kind='service' then
        (s.details->>'qty')::bigint*(s.details->>'rate')::bigint
        else (s.details->>'people')::bigint*(s.details->>'rate')::bigint+(s.details->>'fixed')::bigint end
        -(s.details->>'tax')::bigint),0)
      from public.stay_folio_events s
      left join public.stay_folio_events e on e.tenant_id=s.tenant_id and e.property_id=s.property_id
        and e.hotel_slug=s.hotel_slug and e.subject=s.id::text
        and ((e.kind='stage' and e.details->>'stage'='completed') or e.kind='delivery')
      where s.tenant_id=$1 and s.property_id=$2 and s.hotel_slug=$3
        and (s.kind='service' or s.kind='event')
        and (s.details->>'type'='Minibar' or e.id is not null)
        and ${during("coalesce(e.recorded_at,s.recorded_at)")}
        and not exists(select 1 from public.stay_folio_events x where x.tenant_id=s.tenant_id
          and x.property_id=s.property_id and x.hotel_slug=s.hotel_slug and x.kind='cancel' and x.subject=s.id::text))`:"0"} services,
    ${c.food?`(select count(*) from public.orders where ${scope} and ${during(earned)}
      and (payment_gateway is not null or gateway_order_id is not null)
      and left(payment_metadata->>'keyId',9) is distinct from 'rzp_live_')`:"0"} excluded,
    ${c.food?`(select coalesce(sum(amount_minor),0) from public.food_payment_refunds
      where tenant_id=$1 and property_id=$2 and mode='live' and status='processed' and ${during("coalesce(reviewed_at,created_at)")})`:"0"}
    as refunds
    where $3::text is not null`,args)).rows[0];
  summary.rooms=0;
  summary.refunds=Number(summary.refunds);
  for(const booking of summary.stays||[]) {
    const {refund,gross,tax}=stayAmounts({booking,paidPayments:booking.paid,
      refundedPayments:booking.credited,totalNights:1,overlapNights:1});
    summary.rooms=plus(summary.rooms,amount(gross)-amount(tax));
    summary.refunds=plus(summary.refunds,amount(refund));
  }
  return project(journal,sales,period,menu,summary);
}
module.exports={project,books,dates,prorate};
