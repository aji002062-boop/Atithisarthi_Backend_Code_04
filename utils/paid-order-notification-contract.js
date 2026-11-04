"use strict";
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const object=x=>x!==null&&typeof x==="object"&&!Array.isArray(x);
const identifier=x=>typeof x==="number"?Number.isSafeInteger(x)&&x>0:typeof x==="string"&&/^[1-9]\d*$/.test(x)&&(x.length<19||(x.length===19&&x<="9223372036854775807"));
function canonical(x){return Array.isArray(x)?x.map(canonical):object(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,canonical(x[k])])):x;}
const sameJson=(a,b)=>JSON.stringify(canonical(a))===JSON.stringify(canonical(b));
function validatePaidOrderNotificationEvent(event){
 if(!object(event)||!identifier(event.id)||!UUID.test(event.tenant_id||"")||!identifier(event.property_id)||typeof event.hotel_slug!=="string"||!event.hotel_slug||event.hotel_slug.trim()!==event.hotel_slug||event.source_type!=="order"||event.event_type!=="order_created"||!identifier(event.source_id)||event.dedupe_key!==`order:${event.source_id}:order_created:`||!object(event.payload)||event.payload.eventType==="order_items_added")throw Error("PAID_ORDER_NOTIFICATION_SCOPE_INVALID");
 const id=event.payload.orderId,source=String(event.source_id);
 if(!(identifier(id)&&String(id)===source)&&!(typeof id==="number"&&Number.isInteger(id)&&!Number.isSafeInteger(id)&&BigInt(source)>9007199254740991n&&Number(source)===id))throw Error("PAID_ORDER_NOTIFICATION_SCOPE_INVALID");
 return event;
}
function projectPaidOrderDeliveryEvent(event,enabled){
 if(!enabled)return event;validatePaidOrderNotificationEvent(event);
 if(typeof event.payload.orderId==="number"&&!Number.isSafeInteger(event.payload.orderId))return{...event,payload:{...event.payload,orderId:String(event.source_id)}};
 return event;
}
module.exports={UUID,object,identifier,sameJson,validatePaidOrderNotificationEvent,projectPaidOrderDeliveryEvent};
