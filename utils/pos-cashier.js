"use strict";

const {createHash} = require("node:crypto");
const {z} = require("zod");
const {buildTotals} = require("./food-order-bill");
const {gatewayControlsOrder} = require("./gateway-order");
const {normalizeStaffReportTimeZone} = require("./staff-order-trend");

const scope = "tenant_id=$1 and property_id=$2 and hotel_slug=$3";
const methods = ["cash","upi","card","bank"];
const minor = z.number().int().min(0).max(99999999999);
const note = z.string().trim().max(400);
const stamp = z.string().regex(/^[a-f0-9]{64}$/);
const uuid = z.string().uuid();
const tenderParts=z.array(z.object({method:z.enum(methods), amount:minor.positive(),
    reference:z.string().trim().max(50).regex(/^[a-z0-9._ /-]*$/i).default("")}).strict()).min(1).max(4);
const payment=z.union([z.object({receipt:uuid,stamp,parts:tenderParts}).strict(),
  z.object({receipt:uuid,stamp,complimentary:z.literal(true)}).strict()]);
// Project the latest append-only allocation for an order without rewriting its receipt.
const effectiveParts=`coalesce((select a.after_parts from public.pos_tender_corrections a
  where a.tenant_id=p.tenant_id and a.property_id=p.property_id and a.order_id=p.order_id
    and a.hotel_slug=p.hotel_slug order by a.revision desc limit 1),p.parts)`;
const shiftInput = z.discriminatedUnion("action",[
  z.object({action:z.literal("open"),id:uuid,opening:minor}).strict(),
  z.object({action:z.literal("close"),id:uuid,stamp,counted:minor,note}).strict()
]);
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function check(ok,message,status=409) {
  if (!ok) throw Object.assign(new Error(message),{cashierStatus:status});
}
function parse(schema,value) {
  const result=schema.safeParse(value);
  check(result.success,"Check amounts, references and required fields.",400);
  return result.data;
}
function plus(a,b) {
  const result=a+b;
  check(Number.isSafeInteger(result),"Amount is outside the supported range.");
  return result;
}
const totals = () => ({cash:0,upi:0,card:0,bank:0});
const zone = () => normalizeStaffReportTimeZone(process.env.APP_TIMEZONE);
async function lock(db,keys) {
  await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))",["cashier:"+keys[0]+":"+keys[1]]);
}

async function quote(db,ctx,id,family,writing=false) {
  check(/^[1-9]\d{0,17}$/.test(id),"Invalid order number.",400);
  const {keys,actor}=ctx;
  const {rows}=await db.query(`select * from public.orders where ${scope}
    and (id=$4::bigint or ($5 and parent_order_id=$4::bigint::text))
    order by id ${writing?"for update":""}`,[...keys,id,family]);
  const root=rows.find(o=>String(o.id)===id);
  check(root,"Order not found.",404);
  check(!family || !root.parent_order_id,"Open the main table order.");
  const due=[];
  let total=0;
  for (const order of rows) {
    if (family && (order.payment_status==="paid" || order.status==="cancelled")) continue;
    check(!gatewayControlsOrder(order) && order.status!=="cancelled" &&
      !order.gateway_order_id && !order.payment_gateway && !order.gateway_payment_id &&
      !order.payment_verified_at && !order.paid_at && !order.room_service_charge_to_room &&
      ["unpaid","customer_confirmed"].includes(order.payment_status),
      "Only unpaid manual orders can be collected here. Check the order, gateway or room bill.");
    let bill;
    try { bill=buildTotals(order); } catch { check(false,"No verified total. Review the original bill."); }
    const amount=Math.round(bill.balance*100);
    if(amount===0&&order.totals?.approvalId&&bill.grandTotal===0&&bill.paid===0&&bill.refund===0){
      check(!family,"Close the complimentary order separately before settling the table.");
      check(order.status==="completed"&&order.billing_status==="billed"&&order.bill_number,
        "Complete service and bill the complimentary order first.");
      const entry=parse(uuid,order.totals.approvalId);
      const verified=await db.query(`select 1 from public.staff_approvals where ${scope} and id=$4
        and order_id=$5 and kind='complimentary' and decision='approved'`,[...keys,entry,id]);
      check(verified.rowCount===1,"No verified complimentary approval.");
      return {complimentary:true,total:0,stamp:hash([keys,actor,id,entry,order.order_version])};
    }
    check(amount>0 && bill.paid===0 && bill.refund===0 && amount===Math.round(bill.grandTotal*100),
      "This order needs a balance review before collection.");
    total=plus(total,amount);
    due.push({id:String(order.id),version:String(order.order_version),amount});
  }
  check(due.length,"No unpaid orders remain. Refresh the order.");
  const shift=(await db.query(`select id from public.pos_shifts where ${scope}
    and cashier_id=$4 and closed_at is null`,[...keys,actor])).rows[0]?.id || null;
  return {total,due,shift,stamp:hash([keys,actor,id,family,due,shift])};
}

// Allocate in order and tender order, in integer paise, without rounding prorated shares.
function allocate(due,parts) {
  check(new Set(parts.map(p=>p.method)).size===parts.length,"Use each method once.",400);
  check(due.reduce((s,o)=>plus(s,o.amount),0)===parts.reduce((s,p)=>plus(s,p.amount),0),
    "Payments must equal the full remaining balance.",400);
  const queue=parts.map(p=>({...p}));
  return due.map(order=>{
    let left=order.amount;
    const lines=[];
    while (left>0) {
      const part=queue[0];
      const amount=Math.min(part.amount,left);
      lines.push({...part,amount});
      left-=amount;
      part.amount-=amount;
      if (!part.amount) queue.shift();
    }
    return {...order,parts:lines};
  });
}

async function collect(db,ctx,id,family,body) {
  const input=parse(payment,body);
  const {keys,actor}=ctx;
  const digest=hash([actor,id,family,input]);
  await lock(db,keys);
  const prior=(await db.query(`select request_hash,order_id from public.pos_collections
    where ${scope} and receipt_id=$4 order by order_id`,[...keys,input.receipt])).rows;
  if (prior.length) {
    check(prior.every(r=>r.request_hash===digest),"Receipt was already used. Refresh the order.");
    const {rows}=await db.query(`select * from public.orders where ${scope} and id=any($4::bigint[]) order by id`,
      [...keys,prior.map(r=>r.order_id)]);
    return {rows,replay:true};
  }
  const live=await quote(db,ctx,id,family,true);
  check(input.stamp===live.stamp,"The order or shift changed. Reopen payment and review the total.");
  if(live.complimentary||input.complimentary){
    check(live.complimentary&&input.complimentary,"Review the approved zero balance.");
    // The existing table lifecycle uses 'paid' for a settled balance. Record
    // the zero settlement in the audit log, never in drawer tender lines.
    const closed=await db.query(`update public.orders set payment_status='paid',paid_at=statement_timestamp(),
      order_version=coalesce(order_version,1)+1 where ${scope} and id=$4 and payment_status='unpaid' returning *`,[...keys,id]);
    check(closed.rowCount===1,"Review the current order status.");
    await db.query(`insert into public.staff_day_log(tenant_id,property_id,hotel_slug,id,actor,staff,action,
      business_date,details,fingerprint) values($1,$2,$3,$4,$5,$5,'settle',(now() at time zone $6)::date,$7,$8)`,
      [...keys,input.receipt,actor,zone(),{order:id,approval:closed.rows[0].totals.approvalId},digest]);
    return {rows:closed.rows,replay:false};
  }
  const lines=allocate(live.due,input.parts);
  const {rows}=await db.query(`with paid as (
      update public.orders set payment_status='paid',paid_at=statement_timestamp(),
        order_version=coalesce(order_version,1)+1
      where ${scope} and id=any($4::bigint[]) and payment_status in ('unpaid','customer_confirmed')
      returning *
    ), recorded as (
      insert into public.pos_collections
        (tenant_id,property_id,hotel_slug,order_id,paid_at,cashier_id,shift_id,receipt_id,request_hash,amount_minor,parts)
      select tenant_id,property_id,hotel_slug,p.id,paid_at,$5,$6,$7,$8,l.amount,l.parts
      from paid p join jsonb_to_recordset($9::jsonb) l(id bigint,amount bigint,parts jsonb) on p.id=l.id
      returning order_id
    ) select p.* from paid p join recorded r on r.order_id=p.id order by p.id`,
    [...keys,lines.map(l=>l.id),actor,live.shift,input.receipt,digest,JSON.stringify(lines)]);
  check(rows.length===lines.length,"Collection did not complete. Refresh and check the order.");
  return {rows,replay:false};
}

async function shifts(db,ctx,id=null) {
  const {keys,actor,owner}=ctx;
  const {rows}=await db.query(`with selected as (
    select id,cashier_id,cashier_name,opened_at,opening_minor,closed_at,closed_by,close_summary
    from public.pos_shifts where ${scope} and ($4 or cashier_id=$5) and ($6::uuid is null or id=$6)
    order by closed_at desc nulls first,opened_at desc limit case when $6::uuid is null then
      (select count(*)+20 from public.pos_shifts where ${scope} and closed_at is null) else 1 end
  ) select s.*,coalesce(lines,'[]') as lines from selected s left join lateral (
    select json_agg(json_build_object('order',order_id::text,'parts',${effectiveParts}) order by order_id) as lines
    from public.pos_collections p where ${scope} and shift_id=s.id
  ) x on true order by s.closed_at desc nulls first,s.opened_at desc`,[...keys,owner,actor,id]);
  return rows.map(row=>{
    const sums=totals();
    for (const line of row.lines) for (const part of line.parts) sums[part.method]=plus(sums[part.method],part.amount);
    const opening=Number(row.opening_minor);
    return {id:row.id,cashier:row.cashier_name,mine:String(row.cashier_id)===actor,opened:row.opened_at,
      closed:row.closed_at,opening,...(row.close_summary ? {...row.close_summary,
        currentSums:sums,cashAdjustment:sums.cash-row.close_summary.sums.cash} : {sums,expected:plus(opening,sums.cash),
        orders:row.lines.length,stamp:hash([row.id,row.lines])})};
  });
}

async function shiftAction(db,ctx,body) {
  const data=parse(shiftInput,body);
  const {keys,actor,name}=ctx;
  await lock(db,keys);
  const [current]=await shifts(db,ctx,data.id);
  if (data.action==="open") {
    if (current) {
      check(current.mine && !current.closed && current.opening===data.opening,"Shift already registered.");
      return current;
    }
    check(!(await db.query(`select id from public.pos_shifts where ${scope} and cashier_id=$4
      and closed_at is null`,[...keys,actor])).rowCount,"You already have an open shift.");
    await db.query(`insert into public.pos_shifts(tenant_id,property_id,hotel_slug,id,cashier_id,cashier_name,opening_minor)
      values($1,$2,$3,$4,$5,$6,$7)`,[...keys,data.id,actor,name,data.opening]);
    return (await shifts(db,ctx,data.id))[0];
  }
  check(current,"Shift not found.",404);
  if (current.closed) {
    check(current.signature===hash([actor,data]),"Shift already closed.");
    return current;
  }
  check(current.stamp===data.stamp,"New collections since preview. Refresh before closing.");
  const variance=data.counted-current.expected;
  check((!variance && current.mine) || data.note,"Explain cash differences or a handover for another cashier.",400);
  const summary={orders:current.orders,sums:current.sums,expected:current.expected,counted:data.counted,
    variance,note:data.note,closedBy:name,signature:hash([actor,data])};
  const result=await db.query(`update public.pos_shifts set closed_at=clock_timestamp(),closed_by=$5,close_summary=$6
    where ${scope} and id=$4 and closed_at is null`,[...keys,data.id,actor,summary]);
  check(result.rowCount===1,"Shift already closed.");
  return (await shifts(db,ctx,data.id))[0];
}

module.exports={scope,methods,tenderParts,effectiveParts,minor,note,stamp,hash,parse,check,plus,totals,zone,lock,quote,allocate,collect,shifts,shiftAction};
