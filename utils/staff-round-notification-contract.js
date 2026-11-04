"use strict";
// Pure compatibility contract; no environment, database, timer or sender imports.
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const identifier=value=>typeof value==="number"?Number.isSafeInteger(value)&&value>0:typeof value==="string"&&/^[1-9]\d*$/.test(value)&&value.length<=19&&(value.length<19||value<="9223372036854775807");
const object=value=>value!==null&&typeof value==="object"&&!Array.isArray(value);
const keys=(value,expected)=>object(value)&&Object.keys(value).sort().join("\0")===[...expected].sort().join("\0");
const same=(a,b)=>String(a)===String(b);
function canonical(value){if(Array.isArray(value))return value.map(canonical);if(object(value))return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])]));return value;}
const sameJson=(a,b)=>JSON.stringify(canonical(a))===JSON.stringify(canonical(b));
function isStaffOrderFinancialItemKey(key=""){
  const normalizedKey=String(key||"").replace(/([a-z0-9])([A-Z])/g,"$1_$2").trim().toLowerCase();
  return /(^|_)(price|amount|total|subtotal|tax|gst|discount|savings|cost)(_|$)/.test(normalizedKey);
}
function stripStaffOrderItemFinancials(value){
  if(Array.isArray(value))return value.map(stripStaffOrderItemFinancials);
  if(!value||typeof value!=="object")return value;
  return Object.entries(value).reduce((sanitized,[key,entry])=>{if(!isStaffOrderFinancialItemKey(key))sanitized[key]=stripStaffOrderItemFinancials(entry);return sanitized;},{});
}
function staffRoundNotificationPayload({request,presentation,round}){
  const items=Array.isArray(round.items)?round.items:[];
  return{eventType:"order_items_added",orderId:request.p_order_id,tableNumber:request.p_table_number,
    roundSequence:Number(round.sequence_number||round.sequence||0),kotReference:round.kot_reference||round.kotReference||"",
    items:presentation.includeFinancials?items:stripStaffOrderItemFinancials(items),note:round.note||"",createdByStaff:presentation.actor};
}
function validPresentation(value){return keys(value,["includeFinancials","actor"])&&typeof value.includeFinancials==="boolean"&&keys(value.actor,["id","displayName","role"])&&
  (typeof value.actor.id==="string"||(typeof value.actor.id==="number"&&Number.isSafeInteger(value.actor.id)))&&typeof value.actor.displayName==="string"&&typeof value.actor.role==="string";}
function validateStaffRoundNotificationEvent(event){
  const p=event?.payload,a=p?.createdByStaff;
  if(!event||!identifier(event.id)||!identifier(event.property_id)||!UUID.test(event.tenant_id||"")||
    typeof event.hotel_slug!=="string"||!event.hotel_slug||event.hotel_slug.trim()!==event.hotel_slug||event.source_type!=="order"||!identifier(event.source_id)||event.event_type!=="order_created"||
    !keys(p,["eventType","orderId","tableNumber","roundSequence","kotReference","items","note","createdByStaff"])||p.eventType!=="order_items_added"||typeof p.orderId!=="string"||!same(p.orderId,event.source_id)||
    typeof p.tableNumber!=="string"||!p.tableNumber||!Number.isSafeInteger(p.roundSequence)||p.roundSequence<2||typeof p.kotReference!=="string"||!p.kotReference||!Array.isArray(p.items)||typeof p.note!=="string"||
    !keys(a,["id","displayName","role"])||!(typeof a.id==="string"||(typeof a.id==="number"&&Number.isSafeInteger(a.id)))||typeof a.displayName!=="string"||typeof a.role!=="string")throw new Error("STAFF_ROUND_NOTIFICATION_INTENT_SCOPE_INVALID");
  return event;
}
module.exports={identifier,same,sameJson,object,validPresentation,staffRoundNotificationPayload,stripStaffOrderItemFinancials,validateStaffRoundNotificationEvent};
