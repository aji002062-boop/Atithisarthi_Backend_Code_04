"use strict";
const {z}=require("zod");
const {scope,lock,check,hash,plus,parse,minor,zone}=require("./pos-cashier");
const {prorate,dates}=require("./operations-books");
const {groupFields,quoteGroup,reserve,available}=require("./group-stays");
const {buildRoomCheckoutSummary}=require("./room-checkout-summary");
const uuid=z.string().uuid(),number=z.string().regex(/^[1-9]\d{0,17}$/);
const text=z.string().trim().min(1).max(90),note=z.string().trim().max(300).default("");
const count=z.number().int().min(1).max(100000);
const moment=z.string().datetime();
const company={name:text,contact:text,address:z.string().trim().min(2).max(300),place:z.string().regex(/^\d{2}$/),
  gstin:z.union([z.literal(""),z.string().regex(/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/)]),
  limit:minor,terms:z.number().int().min(0).max(365)};
const stamp=z.string().regex(/^[0-9a-f]{64}$/);
const docs=require("./folio-documents");
const fields={
  invoice:{line:uuid,stamp,company:uuid.nullable(),name:note,address:note,gstin:company.gstin,
    place:z.string().regex(/^(0[1-9]|[1-9][0-9])$/),code:z.string().regex(/^(?:[0-9]{4}|[0-9]{6}|[0-9]{8})$/),rate:z.number().int().min(0).max(10000)},
  credit:{invoice:uuid,stamp,reason:text},
  reversal:{receipt:uuid,key:text,stamp,reason:text},
  checkout:{booking:number,stamp,onAccount:z.boolean(),amount:minor,deferred:minor,method:z.enum(["cash","upi","card","bank_transfer"]),reference:note},
  group:{...groupFields,stamp},link:{name:text,bookings:z.array(number).min(2).max(40)},
  company,venue:{name:text,capacity:count},
  event:{venue:uuid,name:text,customer:text,contact:text,start:moment,end:moment,people:count,package:text,
    rate:minor,fixed:minor,tax:minor,note,group:uuid.nullable()},
  stage:{event:uuid,stage:z.enum(["confirmed","completed","cancelled"]),note},
  service:{booking:number,type:z.enum(["Laundry","Minibar"]),name:text,qty:count,rate:minor.positive(),tax:minor,note},
  delivery:{service:uuid},cancel:{service:uuid,reason:text},
  route:{line:text,stamp,shares:z.array(z.object({payer:text,amount:minor.positive()}).strict()).min(1).max(25)},
  receipt:{stamp,lines:z.array(z.object({key:text,amount:minor.positive()}).strict()).min(1).max(100),
    method:z.enum(["cash","upi","bank_transfer","card"]),reference:text},
  statement:{company:uuid,stamp,keys:z.array(text).min(1).max(500),note}
};
const schema=z.discriminatedUnion("kind",Object.entries(fields).map(([kind,shape])=>z.object({kind:z.literal(kind),id:uuid,...shape}).strict()));
const sum=(a,key)=>a.reduce((n,l)=>plus(n,l[key]),0);
const pick=(list,id)=>{const v=list.find(r=>r.id===id);check(v,"Record unavailable. Refresh this property.",404);return v;};
const cents=v=>Math.round(Number(v)*100);
const canonical=s=>s.toLowerCase().replace(/\s+/g," ").trim();
function charges(e) {
  const value=e.type?e.qty*e.rate:e.people*e.rate+e.fixed;
  check(Number.isSafeInteger(value)&&value>0&&value<=99999999999&&e.tax<=value,
    "Check the quantity, gross amount and included tax.",400);
  return value;
}
function model(stays,events){
  const groups=[],companies=[],venues=[],banquets=[],services=[],receipts=[],statements=[];
  const documents=[],reversals=[],checkouts=[];
  const routes=new Map(),paid=new Map(),billed=new Map(),lines=[];
  for(const e of events){
    const x={...e.details,id:e.id,at:e.at,actor:e.actor};
    switch(e.kind){
      case "group":case "link":groups.push(x);break;
      case "company":companies.push(x);break;
      case "venue":venues.push(x);break;
      case "event":banquets.push({...x,status:"tentative"});break;
      case "stage":pick(banquets,x.event).status=x.stage;break;
      case "service":services.push({...x,status:x.type==="Laundry"?"received":"delivered"});break;
      case "cancel":pick(services,x.service).status="cancelled";break;
      case "delivery":pick(services,x.service).status="delivered";break;
      case "route":routes.set(x.line,x);break;
      case "receipt":
        receipts.push(x);
        for(const l of x.lines)paid.set(l.key,plus(paid.get(l.key)||0,l.amount));
        break;
      case "invoice":case "credit":documents.push(x);break;
      case "checkout":checkouts.push(x);break;
      case "reversal":{
        const original=pick(receipts,x.receipt).lines.find(p=>p.key===x.key);
        check(original&&!original.reversed&&original.amount===x.amount,"Review receipt correction history.");
        original.reversed=x.id;reversals.push(x);
        paid.set(x.key,plus(paid.get(x.key),-x.amount));break;
      }
      case "statement":
        statements.push(x);
        for(const l of x.lines)billed.set(l.key,x.number);
        break;
    }
  }
  const member=new Map();
  for(const g of groups)for(const b of g.bookings)member.set(b,g);
  function add(line,initial="guest"){
    const invoice=documents.find(x=>x.line===line.id&&!x.original);
    if(invoice){
      line.invoice=invoice.number;
      if(documents.some(x=>x.original===invoice.number)){
        if(line.kind==="Banquet")pick(banquets,line.id).credited=true;
        else pick(services,line.id).credited=true;
        return;
      }
    }
    const routing=routes.get(line.id);
    let shares=routing?.shares||[{payer:initial,amount:line.amount}];
    if(!line.amount)return;
    // Preserve fixed splits when a front-desk extension or rate adjustment changes
    // the stay. Flag any changed basis before taking a new allocation or receipt.
    const changed=sum(shares,"amount")!==line.amount;
    if(changed){
      const total=sum(shares,"amount");
      let n=0;
      shares=shares.map(s=>{
        const start=n;n+=s.amount;
        return {...s,amount:prorate(line.amount,n,total)-prorate(line.amount,start,total)};
      });
    }
    let assigned=0;
    const parts=shares.map(({payer,amount},i)=>{
      const key=line.id+"."+i,start=assigned;
      assigned+=amount;
      const tax=prorate(line.tax,assigned,line.amount)-prorate(line.tax,start,line.amount);
      let name;
      if(payer==="guest")name=line.guest;
      else if(payer==="master")name=pick(groups,line.group).name;
      else if(payer.startsWith("person:"))name=payer.slice(7);
      else name=pick(companies,payer).name;
      return {payer,name,key,amount,tax,paid:paid.get(key)||0,statement:billed.get(key)||null};
    });
    const known=sum(parts,"paid");
    let other=line.kind==="Room"?Math.max(0,line.amount-line.balance-known):0;
    const conflict=parts.some(p=>p.paid>p.amount)||(line.kind==="Room"&&known>line.amount-line.balance);
    for(const p of parts){
      const applied=Math.min(other,Math.max(0,p.amount-p.paid));
      other-=applied;p.paid+=applied;p.due=Math.max(0,p.amount-p.paid);
    }
    const transfer=checkouts.find(x=>x.booking===line.booking);
    for(const p of parts)p.onAccount=!!transfer?.credit.some(v=>v.key===p.key&&v.payer===p.payer);
    const routeLocked=!!(known>0||line.invoice||transfer||parts.some(p=>p.statement));
    lines.push({...line,parts,due:sum(parts,"due"),routeLocked,conflict,changed,
      stamp:hash([line,parts,changed,conflict])});
  }
  for(const s of stays){
    const g=member.get(s.id);
    s.group=g?.id||null;
    if(["cancelled","no_show"].includes(s.status))continue;
    add({id:"room:"+s.id,kind:"Room",ref:s.room+" · #"+s.id,booking:s.id,group:s.group,
      guest:s.guest,amount:cents(s.total),tax:cents(s.tax),balance:cents(s.balance),at:s.arrival,
      closed:s.status==="checked_out",status:s.status},g?.company||"guest");
  }
  for(const x of services){
    if(x.status==="cancelled")continue;
    const s=pick(stays,x.booking);
    add({id:x.id,kind:x.type,ref:s.room+" · "+x.qty+" × "+x.name,booking:s.id,group:s.group,guest:s.guest,
      amount:charges(x),tax:x.tax,at:x.at,status:x.status});
  }
  for(const x of banquets){
    if(["tentative","cancelled"].includes(x.status))continue;
    add({id:x.id,kind:"Banquet",ref:x.name+" · "+x.package,guest:x.customer,group:x.group,at:x.start,
      amount:charges(x),tax:x.tax,status:x.status},x.group?"master":"guest");
  }
  const flat=lines.flatMap(l=>l.parts.map(p=>({...p,line:l.id,kind:l.kind,ref:l.ref,guest:l.guest,group:l.group,at:l.at})));
  for(const company of companies)company.due=sum(flat.filter(p=>p.payer===company.id),"due");
  const version=hash([lines.map(l=>[l.id,l.stamp]),events.at(-1)?.id]);
  const result={groups,stays,companies,venues,banquets,services,receipts,statements,lines,flat,version,timezone:zone(),today:dates().today,documents,reversals,checkouts};
  docs.ageing(result);
  return result;
}

async function load(db,c,write=false){
  const events=(await db.query(`select id,kind,details,recorded_at as at,actor_name as actor
    from public.stay_folio_events where ${scope} order by seq`,c.keys)).rows;
  const ids=new Set();
  for(const e of events){
    const d=e.details;
    for(const b of d.bookings||[])ids.add(b);
    if(d.booking)ids.add(d.booking);
    if(d.line?.startsWith("room:"))ids.add(d.line.slice(5));
    for(const l of d.lines||[])if(l.key?.startsWith("room:"))ids.add(l.key.slice(5).split(".")[0]);
  }
  const stays=(await db.query(`select b.id::text,b.guest_name guest,b.check_in_date::text arrival,
    b.check_out_date::text departure,b.total_amount total,b.tax_amount tax,b.balance_amount balance,
    b.booking_status status,coalesce((select r.room_number from public.rooms r where r.tenant_id=b.tenant_id
      and r.property_id=b.property_id and r.hotel_slug=b.hotel_slug and r.id=b.room_id),b.room_id::text) room
    from public.room_bookings b where ${scope}
    and (booking_status in ('confirmed','checked_in','pending') or b.id=any($4::bigint[]))
    order by b.id ${write?"for update of b":""}`,[...c.keys,[...ids]])).rows;
  return model(stays,events);
}
function creditCheck(m){
  check(m.companies.every(c=>c.due<=c.limit),"Corporate credit limit exceeded. Review balances.");
}
function validateEvent(d,m) {
  charges(d);
  const venue=pick(m.venues,d.venue);
  check(venue.capacity>=d.people,"Guest count exceeds venue capacity.");
  if(d.group)pick(m.groups,d.group);
  check(Date.parse(d.start)>=Date.now()&&Date.parse(d.end)>Date.parse(d.start),"Choose a future start and a later end time.");
  check(!m.banquets.some(e=>e.venue===d.venue&&e.status!=="cancelled"&&Date.parse(e.start)<Date.parse(d.end)&&Date.parse(e.end)>Date.parse(d.start)),
    "Venue busy during this period. Check tentative and confirmed events.");
}
function route(m,d){
  const line=pick(m.lines,d.line);
  check(line.stamp===d.stamp&&!line.closed&&!line.routeLocked&&!line.conflict,"Folio changed, billed or settled. Refresh.");
  check(sum(d.shares,"amount")===line.amount,"Shares must add up to the full charge.");
  check(new Set(d.shares.map(s=>canonical(s.payer))).size===d.shares.length,"Combine duplicate payers.");
  for(const s of d.shares){
    if(s.payer==="guest"||s.payer==="master"&&line.group)continue;
    if(s.payer.startsWith("person:")&&s.payer.slice(7).trim())continue;
    pick(m.companies,s.payer);
  }
  return {line:line.id,shares:d.shares};
}
function selected(m,keys,stamp) {
  check(m.version===stamp,"Folio changed. Refresh the balances.");
  check(new Set(keys).size===keys.length,"Choose each charge once.");
  return keys.map(key=>{
    const p=m.flat.find(p=>p.key===key);
    check(p?.due>0,"Charge already settled or unavailable.");
    const l=pick(m.lines,p.line);
    check((!l.closed||p.onAccount)&&!l.conflict&&!l.changed,"Resolve the changed or closed stay first.");
    return p;
  });
}
function statement(m,d,id) {
  const company=pick(m.companies,d.company),lines=selected(m,d.keys,d.stamp);
  check(lines.every(p=>p.payer===company.id&&!p.statement),"Choose unbilled shares from this company only.");
  const due=new Date(Date.parse(m.today)+company.terms*86400000).toISOString().slice(0,10);
  return {number:"CS-"+id.slice(0,13).toUpperCase(),company,lines,due,note:d.note,total:sum(lines,"due")};
}
async function receive(db,c,m,d,id) {
  const parts=selected(m,d.lines.map(x=>x.key),d.stamp),bookings=new Map();
  const lines=parts.map((p,i)=>{
    const amount=d.lines[i].amount;
    check(amount<=p.due,"Receipt exceeds the open balance.");
    const line=pick(m.lines,p.line);
    if(line.kind==="Room")bookings.set(line.booking,plus(bookings.get(line.booking)||0,amount));
    return {key:p.key,amount,kind:p.kind,payer:p.name,ref:p.ref,statement:p.statement};
  });
  check(!m.receipts.some(r=>canonical(r.reference)===canonical(d.reference)),"Receipt reference already recorded.");
  const policy=(await db.query(`select allowed_payment_methods from public.hotel_room_advance_policies where ${scope}`,c.keys)).rows[0];
  check(!policy||policy.allowed_payment_methods.includes(d.method),"Method unavailable for this hotel.");
  // One collection has one external reference, unique per property and method.
  // Attach it once. Every room keeps the shared folio reference in its notes
  // and its own RPC-issued receipt number and booking-specific replay key.
  let transactionRef=d.reference;
  for(const [booking,amount] of bookings){
    const b=pick(m.stays,booking);
    check(["confirmed","checked_in"].includes(b.status)||b.status==="checked_out"&&
      parts.filter(p=>p.line==="room:"+booking).every(p=>p.onAccount),"Only open stays or transferred company balances can take payments.");
    const result=await db.query(`select public.record_room_booking_payment($1,$2,$3,$4,$5,$6,$7,$8,$9) as receipt`,
      [c.keys[2],booking,(amount/100).toFixed(2),d.method,transactionRef,"Folio receipt · "+d.reference,"folio:"+id+":"+booking,c.actor,"owner"]);
    transactionRef=null;
    check(result.rows[0]?.receipt?.payment,"No room receipt returned. Nothing saved.");
    const after=(await db.query(`select balance_amount from public.room_bookings where ${scope} and id=$4`,[...c.keys,booking])).rows[0];
    check(after&&cents(after.balance_amount)===cents(b.balance)-amount,
      "Room balance and payment history need review. Nothing saved.");
  }
  return {lines,total:sum(lines,"amount"),method:d.method,reference:d.reference};
}

async function write(db,c,body){
  const input=parse(schema,body),{kind,id,...d}=input;
  check(c.owner||(["group","link"].includes(kind)&&c.canBook&&!d.company)||
    (["service","delivery"].includes(kind)&&c.rights.includes("stays")),"Owner approval required.",403);
  await lock(db,c.keys);
  const args=[...c.keys,id],fp=hash([c.actor,input]);
  const prior=(await db.query(`select fingerprint from public.stay_folio_events where ${scope} and id=$4`,args)).rows[0];
  if(prior){
    check(prior.fingerprint===fp,"Already submitted with different details. Refresh.");
    return {id,replay:true};
  }
  const m=await load(db,c,true);
  let details=d,subject=id;
  if(kind==="invoice"){
    details=await docs.issue(db,c,m,d);subject=d.line;
  }else if(kind==="credit"){
    details=docs.credit(m,d);subject=details.line;
  }else if(kind==="reversal"){
    details=docs.reverse(m,d);subject=d.receipt;
  }else if(kind==="checkout"){
    subject=d.booking;
    details=await require("./folio-checkout").checkout(db,c,m,d,id,{receive,load,creditCheck});
  }else if(kind==="group"){
    details=await reserve(db,c,d,d.company?pick(m.companies,d.company):null,id);
  }else if(kind==="link"){
    check(new Set(d.bookings).size===d.bookings.length,"Choose distinct bookings.");
    for(const no of d.bookings){
      const booking=pick(m.stays,no);
      check(!booking.group&&["confirmed","checked_in"].includes(booking.status),"Only ungrouped confirmed and in-house rooms can be linked.");
    }
  }else if(kind==="company"||kind==="venue"){
    const list=kind==="company"?m.companies:m.venues;
    check(!list.some(r=>canonical(r.name)===canonical(d.name)||d.gstin&&d.gstin===r.gstin),"This record already exists.");
  }else if(kind==="event"){
    validateEvent(d,m);subject=d.venue;
  }else if(kind==="stage"){
    const event=pick(m.banquets,d.event);
    const next={tentative:["confirmed","cancelled"],confirmed:["completed","cancelled"]};
    check(next[event.status]?.includes(d.stage),"This event changed. Refresh.");
    if(d.stage==="completed")check(Date.parse(event.start)<=Date.now(),"The event has not started yet.");
    if(d.stage==="cancelled"){
      check(!m.receipts.some(r=>r.lines.some(p=>p.key.startsWith(d.event+".")&&!p.reversed)),"Review the deposit before cancellation.");
      check(d.note,"Enter the cancellation reason.");
      check(!m.lines.some(l=>l.id===d.event&&l.routeLocked),"A billed event or deposit needs review before cancellation.");
    }
    subject=d.event;
  }else if(kind==="service"){
    charges(d);subject=d.booking;
    check(pick(m.stays,d.booking).status==="checked_in","Only in-house guests can receive new service charges.");
  }else if(kind==="delivery"||kind==="cancel"){
    const service=pick(m.services,d.service);subject=d.service;
    if(kind==="delivery")check(service.status==="received","Laundry already returned or cancelled.");
    else check(service.status!=="cancelled"&&!pick(m.lines,d.service).routeLocked,"A billed or paid charge cannot be cancelled.");
  }else if(kind==="route"){
    details=route(m,d);subject=d.line;
  }else if(kind==="statement"){
    details=statement(m,d,id);subject=d.company;
  }else if(kind==="receipt"){
    details=await receive(db,c,m,d,id);subject=d.reference;
  }
  await db.query(`insert into public.stay_folio_events
    (tenant_id,property_id,hotel_slug,id,actor_id,actor_name,kind,subject,fingerprint,details)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[...args,c.actor,c.name||"Staff",kind,subject,fp,details]);
  if(kind==="route"||kind==="group"&&d.company)creditCheck(await load(db,c));
  return {id};
}
async function read(db,c,query){
  if(query.from||query.to){
    const from=parse(groupFields.from,query.from),to=parse(groupFields.to,query.to);
    check(c.canBook,"Booking access required.",403);
    const rooms=(await available(db,c,from,to)).map(r=>({id:String(r.id),room:r.room_number,capacity:r.capacity}));
    return {rooms};
  }
  const m=await load(db,c);
  if(c.food&&m.stays.length){
    const {rows}=await db.query(`select room_booking_id::text booking,items,totals,status,payment_status,room_service_charge_to_room
      from public.orders where ${scope} and room_booking_id=any($4::bigint[]) and room_service_charge_to_room`,
      [...c.keys,m.stays.map(s=>s.id)]);
    const orders=new Map();
    for(const o of rows){
      if(!orders.has(o.booking))orders.set(o.booking,[]);
      orders.get(o.booking).push(o);
    }
    for(const s of m.stays){
      const {foodCharges:f}=buildRoomCheckoutSummary({foodOrders:orders.get(s.id)||[]});
      if(f.chargeToRoomAmount)s.food={total:cents(f.chargeToRoomAmount),due:cents(f.outstandingChargeToRoomAmount)};
    }
  }
  if(!c.owner){
    m.companies=[];m.venues=[];m.banquets=[];m.statements=[];m.receipts=[];
    m.documents=[];m.reversals=[];m.checkouts=[];
    m.lines=m.lines.filter(l=>l.kind!=="Banquet"&&!l.parts.some(p=>uuid.safeParse(p.payer).success));
    m.flat=m.lines.flatMap(l=>l.parts.map(p=>({...p,line:l.id,kind:l.kind,ref:l.ref,group:l.group,at:l.at})));
  }
  return {...m,owner:c.owner,canBook:c.canBook,canCheckout:!!c.canCheckout,hotel:c.keys[2]};
}
async function preview(db,c,body) {
  const d=parse(z.object(groupFields).strict(),body);
  check(!d.company||c.owner,"Owner approval required.",403);
  const company=d.company?pick((await load(db,c)).companies,d.company):null;
  return quoteGroup(db,c,d,company);
}
async function attention(db,c,params) {
  const booking=parse(number,params.id);
  const result=await db.query(`with charges as (
    select id::text as id,details from public.stay_folio_events where ${scope}
    and kind='service' and subject=$4
  ), paid as (
    select split_part(l->>'key','.',1) id,sum((l->>'amount')::bigint) amount
    from public.stay_folio_events r cross join lateral jsonb_array_elements(r.details->'lines') l
    where ${scope} and kind='receipt' and split_part(l->>'key','.',1) in (select id from charges)
    group by 1
  ), corrected as (
    select split_part(details->>'key','.',1) id,sum((details->>'amount')::bigint) amount
    from public.stay_folio_events where ${scope} and kind='reversal' group by 1
  )
  select coalesce(sum((s.details->>'rate')::bigint*(s.details->>'qty')::bigint-coalesce(p.amount,0)+coalesce(r.amount,0)),0) due,
    count(*) filter(where s.details->>'type'='Laundry' and not exists(
      select from public.stay_folio_events where ${scope} and kind='delivery' and subject=s.id)) pending
    from charges s left join paid p on p.id=s.id left join corrected r on r.id=s.id
    where not exists(select from public.stay_folio_events where ${scope} and kind in ('cancel','credit') and subject=s.id)`,[...c.keys,booking]);
  const row=result.rows[0];
  return {pending:Number(row.pending),unpaid:Number(row.due)>0,
    ...(c.owner||c.rights.includes("roomPay")?{amount:Number(row.due)}:{})};
}
module.exports={read,preview,write,model,route,validateEvent,statement,attention};
