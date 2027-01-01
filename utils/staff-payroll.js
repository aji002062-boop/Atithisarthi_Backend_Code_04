"use strict";
const {z}=require("zod");
const {scope,zone,minor,stamp,hash,check,plus,parse}=require("./pos-cashier");
const person=z.string().regex(/^[1-9]\d{0,17}$/);
const reason=z.string().trim().min(2).max(90);
const month=z.string().regex(/^20\d\d-(0[1-9]|1[012])$/);
const ref=z.string().uuid();
const form={staff:person,month};
const actions={
  in:{},out:{},
  closePunch:{...form,entry:ref,minutes:z.number().int().min(0).max(1440),note:reason},
  terms:{...form,daily:minor.positive(),hours:z.number().int().min(1).max(24),
    overtime:minor,off:z.number().int().min(-1).max(6)},
  adjust:{...form,date:z.string().date(),minutes:z.number().int().min(0).max(1440),note:reason},
  advance:{...form,amount:minor.positive(),note:reason},
  voidAdvance:{...form,entry:ref,note:reason},
  clearTerms:{...form,stamp},finalize:{...form,stamp},paid:{...form,entry:ref,note:reason}
};
function schema(extra) {
  return z.discriminatedUnion("action",Object.entries({...actions,...extra}).map(([action,fields])=>
    z.object({action:z.literal(action),id:ref,...fields}).strict()));
}
function calendar(date=new Date()) {
  return new Intl.DateTimeFormat("sv-SE",{timeZone:zone()}).format(date);
}
function latest(rows,action) {return rows.find(r=>r.action===action);}
async function directory(db,c) {
  // A former employee can still have an unsettled last pay period.
  return (await db.query(`select id::text,display_name as name,role,is_active as active from public.hotel_staff_access
    where ${scope} and role <> 'owner' and ($4::boolean or id=$5)
    order by is_active desc,display_name,id`,[...c.keys,c.owner,c.actor])).rows;
}
async function clock(db,c,staff) {
  const {rows}=await db.query(`select id,action,at,business_date::text as date from public.staff_day_log
    where ${scope} and staff=$4 and action in ('in','out') order by seq desc limit 1`,[...c.keys,staff]);
  return rows[0]?.action==="in"?rows[0]:null;
}
function calculate(events,terms,period) {
  const dates=new Map();
  const reversed=new Set(events.filter(e=>e.action==="voidAdvance").map(e=>e.details.entry));
  const advances=[];
  let earned=0,extra=0,regular=0,ot=0,advance=0,worked=0;
  for (const e of events) {
    if(e.action==="advance"&&!reversed.has(e.id)) {
      advance=plus(advance,e.details.amount);
      advances.push({id:e.id,at:e.at,...e.details});
    }
    if(!["in","out","adjust"].includes(e.action))continue;
    if(!dates.has(e.date))dates.set(e.date,{date:e.date,minutes:0,punches:[]});
    const row=dates.get(e.date);
    if(e.action==="adjust" && !row.adjustment)row.adjustment=e.details;
    if(e.action==="out")row.minutes+=e.details.minutes;
    if(e.action!=="adjust")row.punches.push({action:e.action,at:e.at,note:e.details.note});
  }
  const days=[...dates.values()].sort((a,b)=>b.date.localeCompare(a.date));
  for(const d of days) {
    if(d.adjustment)d.minutes=d.adjustment.minutes;
    if(d.minutes>1440)d.review=true;
    worked+=d.minutes;
    if(!terms)continue;
    d.rest=new Date(d.date).getUTCDay()===terms.off;
    d.regular=d.rest?0:Math.min(d.minutes,terms.hours*60);
    d.overtime=d.minutes-d.regular;
    regular+=d.regular;
    ot+=d.overtime;
    earned=plus(earned,Math.round(terms.daily*d.regular/(terms.hours*60)));
    extra=plus(extra,Math.round(terms.overtime*d.overtime/60));
  }
  return {period,terms,days,advances,worked,regular,ot,earned,extra,advance,net:plus(plus(earned,extra),-advance)};
}
async function payroll(db,c,staff,period) {
  check(c.owner||staff===c.actor,"Only your own attendance is available.",403);
  parse(month,period);
  const args=[...c.keys,staff,period+"-01"];
  const {rows}=await db.query(`select id,action,at,business_date::text as date,details from public.staff_day_log
    where ${scope} and staff=$4 and business_date >= $5::date and business_date < $5::date+interval '1 month'
      and action in ('in','out','adjust','advance','voidAdvance','finalize','paid') order by seq desc`,args);
  const fixed=latest(rows,"finalize"),paid=latest(rows,"paid");
  const active=await clock(db,c,staff);
  if(fixed)return {...fixed.details,final:fixed.id,closed:fixed.at,paid:paid?.at,reference:paid?.details.note,active};
  const terms=(await db.query(`select details from public.staff_day_log where ${scope} and staff=$4 and
    action='terms' and business_date <= $5::date order by business_date desc,seq desc limit 1`,args)).rows[0]?.details||null;
  const pay=calculate(rows,terms?.disabled?null:terms,period);
  return {...pay,active,stamp:hash([staff,pay,active])};
}
async function attendance(db,c,v,today) {
  if(v.action==="in"||v.action==="out") {
    check(!c.owner,"Use a staff login to punch in.",403);
    const start=await clock(db,c,c.actor);
    if(v.action==="in") {
      check(!start,"Already clocked in.");
      return {date:today,details:{}};
    }
    check(start,"Already clocked out.");
    const at=(await db.query("select clock_timestamp() as at")).rows[0].at;
    const minutes=Math.floor((at-start.at)/60000);
    check(minutes>=0,"Clock changed. Try again.");
    // Keep the original shift and flag long punches for an owner correction.
    return {date:start.date,details:{minutes}};
  }
  check(c.owner,"Owner only.",403);
  const {id,staff,month:period,action,...fields}=v;
  const employee=(await directory(db,c)).find(r=>r.id===staff);
  check(employee,"Staff account unavailable.",404);
  const p=await payroll(db,c,staff,period);
  const date=period+"-01";
  if(action==="paid"){
    check(p.final===v.entry&&!p.paid && p.net>0,"Select an unpaid final salary.");
    return {date,details:fields};
  }
  check(!p.final,"This month's payroll is locked.");
  if(action==="closePunch"){
    check(p.active?.id===v.entry&&p.active.date.startsWith(period),"Punch changed. Open the starting month and review.");
    return {action:"out",date:p.active.date,details:fields};
  }
  if(action==="adjust"){
    check(v.date.startsWith(period)&&v.date<=today&&v.date!==p.active?.date,"Choose a closed workday.",400);
    return {date:v.date,details:fields};
  }
  if(action==="clearTerms"){
    check(p.terms&&v.stamp===p.stamp,"Review the current pay terms first.");
    return {action:"terms",date,details:{disabled:true}};
  }
  if(action==="finalize") {
    check(period<today.slice(0,7)&&p.terms&&p.stamp===v.stamp&&!p.active?.date.startsWith(period),
      "Close all punches and review a completed month before locking.");
    check(!p.days.some(d=>d.review),"Correct shifts over 24 hours before locking.");
    check(p.net>=0,"Resolve excess advances before locking.");
    return {date,details:{...p,active:null,employee:employee.name}};
  }
  if(action==="voidAdvance")check(p.advances.some(r=>r.id===v.entry),"Advance already reversed or not found.");
  if(action==="advance")check(period===today.slice(0,7),"Record advances in the current month.");
  return {date,details:fields};
}
module.exports={person,ref,reason,month,schema,calendar,attendance,directory,payroll,calculate};
