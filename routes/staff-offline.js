"use strict";

// A device supplies intent, never an invoice, a staff identity or a server price.
const { z } = require("zod");
const { context, failure } = require("./staff-cashier");
const { scope, hash, parse, check, minor, stamp, zone, lock, quote, collect } = require("../utils/pos-cashier");
const { withTenantTransaction, orderInputsSql } = require("../utils/tenant-database");
const { createTenantMutationClient } = require("../utils/tenant-mutation-client");
const { buildHotelOrderingSettings } = require("../utils/hotel-ordering-settings");
const { resolveTableForOrder, tableResponse, tableKey } = require("../utils/restaurant-tables");
const { isCategoryEligible, normalizeMenuCategoryKey } = require("../utils/menu-categories");
const { buildExactOrderFinancialSnapshot, decimalToScaledInteger } = require("../utils/exact-money");
const { getOrderTrackingColumns } = require("../utils/order-tracking");
const { finalizeTask6PosBilling } = require("../utils/task6-pos-billing-finalizer");
const { env } = require("../config/env");
const { buildMenuComboPresentationMap } = require("../utils/menu-combos");

const uuid = z.string().uuid();
const line = z.object({
  id:z.string().min(1).max(120), name:z.string().min(1).max(250), price:minor,
  qty:z.number().int().min(1).max(100), note:z.string().trim().max(500), parts:z.string().max(1500).default("")
}).strict();
const ticket = z.object({
  request:uuid, account:stamp, shift:uuid.nullable(), capturedAt:z.string().datetime(),
  table:z.string().trim().min(1).max(40).regex(/^[^\x00-\x1f\x7f]+$/), tableId:z.string().regex(/^\d+$/).nullable(),
  lines:z.array(line).min(1).max(100), note:z.string().trim().max(400), gst:minor,
  total:minor.positive(), stage:z.enum(["new","preparing","served"]), bill:z.boolean(), cash:z.boolean()
}).strict();
const envelope = z.object({ ticket, acceptPeriod:stamp.optional() }).strict();
const account = ctx => hash([...ctx.keys,ctx.actor]);
const can = (ctx, right) => ctx.owner || ctx.rights.includes(right);
const scale = (n, precision) => Number(decimalToScaledInteger(n,precision));
const day = date => new Intl.DateTimeFormat("en-CA",{timeZone:zone()}).format(date);
const period = (ctx,shift) => hash([account(ctx),shift,day(new Date())]);

function authorize(ctx,t) {
  check(can(ctx,"take") && (!t || (t.account === account(ctx) && (!t.bill || can(ctx,"bill")) &&
    (!t.cash || (t.bill && can(ctx,"collect"))) && (t.stage !== "served" || can(ctx,"serve")) &&
    (t.stage === "new" || can(ctx,"prepare")))), "Sign in with the original account and check POS permissions.",403);
}

async function catalogue(db,ctx,t) {
  const ids = t && t.lines.map(i=>i.id);
  const {keys} = ctx;
  const {rows:[data]} = await db.query(orderInputsSql(false,!t), t ? [...keys,ids] : keys);
  check(data?.hotel?.hotel_slug === keys[2], "Check the hotel profile.");
  const settings = buildHotelOrderingSettings(data.settings,keys[2]);
  check(settings.staffOrderingEnabled !== false, "Staff ordering is paused.",403);
  const categories = new Set((data.categories || []).filter(c=>isCategoryEligible(c,"staff"))
    .map(c=>normalizeMenuCategoryKey(c.category_key)).filter(Boolean));
  const eligible = (data.menu || []).filter(m=>categories.has(normalizeMenuCategoryKey(m.category)));
  const combos = eligible.filter(m=>m.item_type==="combo");
  const items = eligible.filter(m=>(m.item_type || "single")==="single").map(m=>({
    id:String(m.item_id),name:m.name,category:m.category,price:scale(m.price,2)
  }));
  if (combos.length) {
    const params=[...keys,combos.map(m=>m.item_id)];
    const lookup=`${scope} and combo_item_id=any($4::text[])`;
    const children=(await db.query(`select * from public.menu_combo_items where ${lookup} order by sort_order,id`,params)).rows;
    const settingsRows=(await db.query(`select * from public.menu_combo_settings where ${lookup}`,params)).rows;
    const details=(await db.query(`select hotel_slug,item_id,name,category,price from public.menu_items where ${scope}
      and is_available and not is_archived and item_id=any($4::text[])`,[...keys,children.map(c=>c.child_item_id)])).rows;
    const map=buildMenuComboPresentationMap({hotelSlug:keys[2],menuItems:combos,comboChildRows:children,
      comboSettingsRows:settingsRows,childMenuItems:details});
    for (const m of combos) {
      const combo=map.get(m.item_id);
      if (!combo?.comboItems.length || combo.startDate || combo.endDate || combo.startTime || combo.endTime ||
          combo.comboItems.some(i=>!details.some(d=>d.item_id===i.itemId))) continue;
      const parts=combo.comboItems.map(i=>i.quantity+" × "+i.name).join(", ");
      if (parts.length<=1500) items.push({id:String(m.item_id),name:m.name,category:m.category,price:scale(m.price,2),
        parts,...(t?{combo}:{})});
    }
  }
  const shift = can(ctx,"collect") ? (await db.query(`select id from public.pos_shifts where ${scope}
    and cashier_id=$4 and closed_at is null`,[...keys,ctx.actor])).rows[0]?.id || null : null;
  const snapshot = {
    account:account(ctx), slug:keys[2], hotel:data.hotel.hotel_name, shift, gst:scale(data.hotel.gst_percent ?? 5,4),
    items, tables:(data.tables || []).map(tableResponse).filter(r=>r.isActive && r.operationalStatus==="active")
      .map(r=>({id:String(r.id),code:r.tableCode})),
    enforce:!!settings.enforceTableMaster, rights:["prepare","serve","bill","collect"].filter(r=>can(ctx,r)),
    asOf:new Date().toISOString(), offlineUntil:new Date(Date.now()+8*3600000).toISOString()
  };
  if (t) {
    const resolved = await resolveTableForOrder({hotelSlug:keys[2],tableNumber:t.table,restaurantTableId:t.tableId || "",
      orderingSettings:settings,tableRows:data.tables || []});
    check(resolved.ok && tableKey(resolved.tableNumber) === tableKey(t.table) &&
      (resolved.restaurantTableId ? String(resolved.restaurantTableId) : null) === t.tableId,
      "Table changed or unavailable. Check the floor before retrying.");
  }
  return snapshot;
}

function pricing(live,t) {
  check(live.gst===t.gst,"GST changed. Check the collected amount before posting.");
  const byId = new Map(live.items.map(i=>[i.id,i]));
  const items = t.lines.map(l=>{
    const m=byId.get(l.id);
    check(m && m.name===l.name && m.price===l.price && (m.parts || "")===l.parts,"Menu or price changed. Review the original ticket with the cashier.");
    return {id:m.id, name:m.name, category:m.category, categoryName:m.category, qty:l.qty, note:l.note,
      price:m.price/100, lineTotal:m.price*l.qty/100, itemType:"single", comboItems:[], originalPrice:0, savings:0,
      ...(m.combo && {itemType:"combo",comboItems:m.combo.comboItems,originalPrice:m.combo.originalPrice,savings:m.combo.savings})};
  });
  const result = buildExactOrderFinancialSnapshot({items,gstPercent:live.gst/10000,deliveryCharge:0});
  check(scale(result.totals.total,2) === t.total,"Ticket total differs from the verified bill.");
  return result;
}

function receipt(ctx,t,row,replay) {
  check(row && String(row.created_by_staff_id)===ctx.actor && row.hotel_slug===ctx.keys[2] &&
    (!t.bill || row.bill_number) && (!t.cash || row.payment_status==="paid"),"Could not verify the complete receipt.");
  return {success:true,account:account(ctx),request:t.request,orderId:String(row.id),billNumber:row.bill_number || null,
    paid:row.payment_status==="paid",replay};
}

async function postTicket(db,ctx,body) {
  const {ticket:t,acceptPeriod}=parse(envelope,body);
  authorize(ctx,t);
  await lock(db,ctx.keys);
  const key="offline:"+t.request;
  const signature=hash(t);
  // Resolve a lost reply before checking today's prices, table occupancy or shift.
  const prior=(await db.query(`select * from public.orders where ${scope}
    and creation_idempotency_scope='staff_table_order_create' and creation_idempotency_key=$4`,[...ctx.keys,key])).rows[0];
  if (prior) {
    check(prior.creation_request_fingerprint===signature,"Ticket already posted with different details.");
    return receipt(ctx,t,prior,true);
  }
  const live=await catalogue(db,ctx,t);
  const captured=new Date(t.capturedAt);
  check(+captured<=Date.now()+300000,"Check the device clock.");
  const current=period(ctx,live.shift);
  if ((day(captured)!==day(new Date()) || (t.cash && live.shift!==t.shift)) && acceptPeriod!==current) {
    return {review:current,message:"Shift or date changed. Review before posting to the current day and shift."};
  }
  const {items,totals}=pricing(live,t);
  const note=["Offline KOT "+t.request+" · "+t.capturedAt+" · "+t.stage+" · check paper ticket before preparing",t.note]
    .filter(Boolean).join("\n");
  const order={hotel_name:live.hotel,hotel_slug:live.slug,customer_name:"Table Guest",customer_phone:"",
    customer_address:"Dine-in table "+t.table,payment_method:"COD",note,items,totals,whatsapp_message:note,
    order_type:"dine-in",table_number:t.table,restaurant_table_id:t.tableId,order_source:"staff",status:"new",
    payment_status:"unpaid",billing_status:"not_billed",created_by_staff_id:ctx.actor,...getOrderTrackingColumns()};
  const result=(await db.query(`select public.task6_create_order_atomic('staff_table_order_create',$1,$2,$3::jsonb) as result`,
    [key,signature,JSON.stringify(order)])).rows[0].result;
  check(result?.code!=="TABLE_HAS_ACTIVE_ORDER","Table already has an open order. Review it before retrying.");
  let row=result?.order;
  check(result?.created && row?.id,"Order could not be verified. Check the table.");
  const id=String(row.id);
  for (const stage of t.stage==="served" ? ["preparing","ready","served"] : t.stage==="preparing" ? ["preparing"] : []) {
    row=(await db.query(`update public.orders set kitchen_status=$5,status=$6,order_version=coalesce(order_version,1)+1
      where ${scope} and id=$4 returning *`,[...ctx.keys,id,stage,stage==="served"?"completed":"preparing"])).rows[0];
    check(row,"Could not update the kitchen ticket.");
  }
  if (t.cash) {
    const q=await quote(db,ctx,id,false,true);
    check(q.total===t.total && q.shift===live.shift,"Cash total or shift changed. Review before posting.");
    row=(await collect(db,ctx,id,false,{stamp:q.stamp,receipt:t.request,parts:[{method:"cash",amount:q.total}]})).rows[0];
  }
  if (t.bill) {
    // Keep reads, snapshot, numbering and receipt inside the same tenant transaction.
    let pending=Promise.resolve();
    const client=createTenantMutationClient(ctx.scope,{transactionRunner:(_scope,fn)=>{
      const run=pending.then(()=>fn(db));
      pending=run.catch(()=>{});
      return run;
    }});
    const final=await finalizeTask6PosBilling({sourceClient:client,databaseClient:client,hotelSlug:live.slug,orderId:id,
      finalizeScope:"single_bill",idempotencyKey:"offline-bill:"+t.request,actorUserId:ctx.actor,
      actorRole:ctx.owner?"owner":"staff",actorDisplayName:ctx.name});
    check(final.ok,final.message || "Unable to issue bill.",final.status);
    row=final.orders[0];
  }
  return receipt(ctx,t,row,false);
}

async function handle(req,res) {
  res.set("Cache-Control","private, no-store");
  try {
    const ctx=context(req);
    authorize(ctx);
    const readOnly=req.method==="GET";
    check(!req.staffPlan.managed || req.staffPlan.commercialActive===true,"New orders are not available on this plan.",403);
    check(env.tenantRuntimeEnabled && env.tenantRuntimeWritesEnabled,"Tenant POS unavailable.",503);
    if (readOnly && req.query?.probe==="1") return res.json({success:true,account:account(ctx)});
    const data=await withTenantTransaction(ctx.scope,db=>readOnly ? catalogue(db,ctx) : postTicket(db,ctx,req.body),{readOnly});
    if (data.review) return res.status(409).json({success:false,...data});
    if (!readOnly && !data.replay) req.publishCommittedOrderChange?.(data.orderId);
    return res.json(readOnly?{success:true,...data}:data);
  } catch (error) { return failure(res,error); }
}

module.exports={handle,postTicket,catalogue,pricing,authorize,account};
