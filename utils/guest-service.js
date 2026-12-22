"use strict";
// Keep service requests in the existing Support queue. Never accept a client-supplied
// restaurant, table, price, order state, request status or staff identity.
const { withTenantTransaction } = require("./tenant-database");
const { getTenantRequestScope } = require("./tenant-request-context");
const { createTenantMutationClient } = require("./tenant-mutation-client");
const { createNotificationEventSafely } = require("./notifications");
const { publishNotificationEvent } = require("./notification-live");
const { env } = require("../config/env");
const labels = Object.freeze({
  water:"Water", clean:"Clean table", help:"Call waiter", tissue:"Tissues",
  fork:"Cutlery", bill:"Request bill", delay:"Order timing", change:"Change request",
  cancel:"Cancellation request", payment:"Payment or refund help", complaint:"Complaint"
});
const tableKeys = ["water","clean","help","tissue","fork","bill"];
const questionKeys = ["delay","change","cancel","payment","complaint"];
const valid = k => typeof k === "string" && Object.hasOwn(labels,k);
const open = status => status==="new" || status==="acknowledged";
const error = (status,message) => { throw Object.assign(new Error(message),{guestStatus:status}); };
const scopeParams = s => [s.tenantId,s.propertyId,s.propertySlug];
const enabled = (row,k) => row.options?.[k] !== false;
function services(row,qr) {
  const terminal = ["completed","payment_failed","cancelled"].includes(row.status);
  const closed = terminal || ["closed","billed"].includes(row.billing_status);
  const settled = ["paid","refunded"].includes(row.payment_status);
  let keys = [];
  if(qr && !closed && row.stage!=="cancelled" && row.table_active) {
    keys = tableKeys.filter(k=>k!=="bill" || (!settled && !row.bill_number && row.billing_status!=="bill_ready"));
  }
  if(!qr && row.order_source==="website" && !row.table_number && row.recent) {
    keys = questionKeys.filter(k=> {
      if(k==="complaint" || k==="payment")return true;
      if(closed || row.status==="payment_pending" || ["ready","served","cancelled"].includes(row.kitchen_status))return false;
      return true;
    });
  }
  return keys.filter(k=>enabled(row,k));
}
const profile = `p.theme #> '{business,restaurant,guestService}' as options,
  p.theme #> '{aiAssistant,enabled}' as assistant_enabled,
  coalesce(nullif(p.theme #>> '{business,restaurant,phone}',''),p.contact->>'phone') as phone`;
const fields = `o.id::text as id,o.hotel_name,o.hotel_slug,o.table_number,o.status,o.order_type,o.order_source,
  o.kitchen_status,o.payment_status,o.billing_status,o.bill_number,
  o.created_at > now()-interval '7 days' as recent,${profile}`;
const scopeWhere = "o.tenant_id=$1 and o.property_id=$2 and o.hotel_slug=$3";
const joinProfile = "left join public.hotel_profiles p on p.tenant_id=o.tenant_id and p.property_id=o.property_id and p.hotel_slug=o.hotel_slug";
const qrSql = `select ${fields}, q.items,q.totals_delta,q.note,q.created_at,q.updated_at,q.row_version,
  q.round_sequence,q.status as submission_status,q.edit_expires_at,
  t.is_active and t.operational_status='active' as table_active,
  case when o.status='cancelled' or q.status='cancelled' then 'cancelled'
       when o.status='completed' then 'served'
       when q.round_sequence=1 then coalesce(o.kitchen_status,o.status,q.status)
       else coalesce(r.status,q.status) end as stage,
  (select jsonb_agg(jsonb_build_object('sequence',x.round_sequence,'total',x.totals_delta->'total',
     'cancelled',x.status='cancelled' or coalesce(xr.status,'')='cancelled') order by x.round_sequence)
   from public.qr_order_submissions x left join public.order_rounds xr
     on xr.tenant_id=x.tenant_id and xr.property_id=x.property_id and xr.hotel_slug=x.hotel_slug
      and xr.order_id=x.order_id and xr.sequence_number=x.round_sequence
   where x.tenant_id=q.tenant_id and x.property_id=q.property_id and x.hotel_slug=q.hotel_slug
     and x.qr_session_id=q.qr_session_id and x.order_id=q.order_id) rounds
  from public.qr_order_submissions q
  join public.qr_customer_sessions s using (tenant_id,property_id,hotel_slug,restaurant_table_id)
  join public.restaurant_table_qr_tokens k using (tenant_id,property_id,hotel_slug,restaurant_table_id)
  join public.restaurant_tables t on t.tenant_id=q.tenant_id and t.property_id=q.property_id
    and t.hotel_slug=q.hotel_slug and t.id=q.restaurant_table_id
  join public.orders o on o.tenant_id=q.tenant_id and o.property_id=q.property_id and o.hotel_slug=q.hotel_slug
    and o.id=q.order_id::bigint and o.restaurant_table_id=q.restaurant_table_id
  left join public.order_rounds r on r.tenant_id=q.tenant_id and r.property_id=q.property_id
    and r.hotel_slug=q.hotel_slug and r.order_id=q.order_id and r.sequence_number=q.round_sequence
  ${joinProfile}
  where ${scopeWhere} and s.id=q.qr_session_id and s.id=$4::uuid and q.public_reference=$5::uuid
    and s.revoked_at is null and s.expires_at>now() and k.id=s.qr_token_id and k.is_active
    and k.revoked_at is null and k.token_version=s.qr_token_version and o.order_source='qr'`;
const refundSql = `
  (select jsonb_agg(jsonb_build_object('amount',f.amount_minor,'status',f.status,'mode',f.mode))
   from public.food_payment_refunds f where f.tenant_id=o.tenant_id and f.property_id=o.property_id
   and f.order_id=o.id) refunds`;
const webSql = `select ${fields}, ${refundSql}
  from public.orders o ${joinProfile} where ${scopeWhere} and o.id::text=$4 and o.tracking_token=$5`;
const historySql = `select status,metadata->>'service' as service,metadata->>'requestId' as key,
    metadata->>'session' as session,updated_at from public.order_support_requests
    where tenant_id=$1 and property_id=$2 and hotel_slug=$3 and order_id=$4
      and metadata ? 'service' order by created_at desc,id desc`;
// Include the customer's own support history in the status read. Do not return
// free text, credentials or request identifiers to a guest.
const activity = `(select jsonb_agg(jsonb_build_object('service',h.metadata->>'service','status',h.status,
  'updated_at',h.updated_at,'session',h.metadata->>'session') order by h.created_at desc,h.id desc)
  from public.order_support_requests h where h.tenant_id=o.tenant_id and h.property_id=o.property_id
    and h.hotel_slug=o.hotel_slug and h.order_id=o.id::text and h.metadata ? 'service') as activity`;
function present(row,history,session) {
  const requests = [];
  for(const entry of history){
    if(!valid(entry.service) || entry.session!==(session||null) ||
        requests.some(r=>r.service===entry.service))continue;
    requests.push({service:entry.service,status:entry.status,updatedAt:entry.updated_at});
  }
  const refunds=(row.refunds||[]).filter(f=>["LIVE","TEST"].includes(f.mode))
    .map(f=>({amountMinor:Number(f.amount),status:f.status,mode:f.mode}));
  return { options:services(row,!!session),requests,refunds,
    assistant:row.assistant_enabled!==false,phone:/^\+?\d{7,15}$/.test(row.phone||"")?row.phone:"" };
}
function qrView(row,reference,service) {
  const editable = ["pending","new"].includes(row.submission_status) &&
    ["new","pending","received"].includes(row.stage) && !["billed","closed","bill_ready"].includes(row.billing_status)
    && (!row.edit_expires_at || Date.parse(row.edit_expires_at)>Date.now());
  return {publicReference:reference, status:row.stage, editable,version:Number(row.row_version||1),
    roundSequence:row.round_sequence,items:row.items,totals:row.totals_delta,note:row.note||"",
    createdAt:row.created_at,updatedAt:row.updated_at,hotelName:row.hotel_name,tableNumber:row.table_number,
    orderId:row.id,rounds:row.rounds, paymentStatus:row.payment_status,billingStatus:row.billing_status,
    orderClosed:["completed","cancelled"].includes(row.status)||row.billing_status==="closed",service};
}
function command(body) {
  if(!body || !valid(body.service) || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(body.requestId||"") ||
    typeof body.requestId!=="string" || (body.note!==undefined && typeof body.note!=="string") ||
    /[<>\u0000-\u001f\u007f]/.test(body.note||"") || (body.note||"").length>280)
    error(400,"Check your request and use a single line of up to 280 characters.");
  const note=(body.note||"").trim();
  if(["change","complaint"].includes(body.service)&&!note)error(400,"Add a short description.");
  return {service:body.service,requestId:body.requestId,note};
}
async function save(c,scope,row,session,input,history) {
  const {service,requestId,note}=command(input);
  const duplicate=history.find(x=>x.key===requestId || (x.service===service && open(x.status)));
  if(duplicate){
    if(duplicate.service!==service || duplicate.session!==(session||null))
      error(409,"A request is already being handled. Please check with staff.");
    return {duplicate:true,status:duplicate.status};
  }
  if(!services(row,!!session).includes(service))error(409,"This option is not available for your order. Refresh the status.");
  const bill=service==="bill";
  const record={tenant_id:scope.tenantId,property_id:scope.propertyId,hotel_slug:scope.propertySlug,
    hotel_name:row.hotel_name||"",order_id:row.id,table_number:row.table_number||"",
    request_type:bill?"bill":"help",status:"new",order_status:row.status,source:"order_tracking",
    message:bill?"Customer requested the bill from the order tracking page.":"Customer requested staff help from the order tracking page.",
    metadata:{service,requestId,note,session:session||null,orderSource:row.order_source,orderType:row.order_type},
    updated_at:new Date().toISOString()};
  if(env.task7SupportNotificationOutboxEnabled){
    const {rows}=await c.query("select public.task7d_create_support_source_with_intent($1::jsonb) result",[record]);
    const saved=rows[0]?.result;
    if(!saved?.source_record?.id || !saved.notification_event?.id)throw Error("Support receipt missing");
    return {event:saved.notification_event};
  }
  const {rows}=await c.query(`insert into public.order_support_requests
    (tenant_id,property_id,hotel_slug,hotel_name,order_id,table_number,request_type,status,
      order_status,source,message,metadata,updated_at)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning id`,
    [record.tenant_id,record.property_id,record.hotel_slug,record.hotel_name,row.id,record.table_number,
      record.request_type,record.status,row.status,record.source,record.message,record.metadata,record.updated_at]);
  return {record,id:rows[0].id};
}
async function processGuest(c,scope,{session,reference,orderId,token,input}){
  if(session&&!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(reference))
    error(404,"This table order link is not available.");
  const params=scopeParams(scope);
  const sql=session?qrSql:webSql;
  const statement=input?sql+" for update of o":sql.replace("select ","select "+activity+", ");
  const result=await c.query(statement,
    [...params,...(session?[session,reference]:[orderId,token])]);
  const row=result.rows[0];
  if(!row)error(404,"This order is not available in your session.");
  // Read after the order lock. Concurrent requests from two tabs cannot both insert.
  if(input){
    const history=(await c.query(historySql,[...params,row.id])).rows;
    return save(c,scope,row,session,input,history);
  }
  const service=present(row,row.activity||[],session);
  if(session)return qrView(row,reference,service);
  return {service,allowBill:enabled(row,"bill"),allowHelp:enabled(row,"help")};
}
async function guest(req,args) {
  const scope=getTenantRequestScope(req);
  const result=await withTenantTransaction(scope,c=>processGuest(c,scope,args),{readOnly:!args.input});
  if(!args.input)return result;
  // Only publish after COMMIT. Staff polling uses the same durable support row.
  if(result.event){try{publishNotificationEvent(result.event)}catch{/* Durable delivery remains queued. */}}
  if(result.record){
    const r=result.record;
    void createNotificationEventSafely({databaseClient:createTenantMutationClient(scope),
      tenantId:scope.tenantId,propertyId:scope.propertyId,hotelSlug:scope.propertySlug,
      sourceType:"support_request",sourceId:result.id,payload:{supportRequestId:result.id,
        hotelName:r.hotel_name,hotelSlug:r.hotel_slug,orderId:r.order_id,tableNumber:r.table_number,
        requestType:r.request_type,status:r.status,orderStatus:r.order_status,
        message:labels[r.metadata.service],source:r.source}});
  }
  return {success:true,duplicate:!!result.duplicate,status:result.status||"new",service:args.input.service};
}
async function submit(req,res,args){
  res.set("Cache-Control","no-store");
  try{
    const result=await guest(req,{...args,input:req.body||{}});
    return res.status(result.duplicate?200:201).json(result);
  }catch(e){
    return res.status(e.guestStatus||503).json({success:false,message:e.guestStatus?e.message:"Could not confirm the request. Refresh before retrying."});
  }
}
module.exports={guest,submit,processGuest,services,labels,command};
