"use strict";
const {env}=require("../config/env");
const {publishNotificationEvent}=require("./notification-live");
const logger=require("./logger");
const RPC="task7d_create_support_source_with_intent";
const failure=code=>({data:null,error:{code,message:code},intentPersisted:false});
const same=(left,right)=>String(left)===String(right);
const identifier=value=>!(typeof value==="number"&&!Number.isSafeInteger(value))&&/^[1-9]\d*$/.test(String(value??""));
function unwrap(value){if(Array.isArray(value)){if(value.length!==1)return null;value=value[0];}return value?.[RPC]||value;}
async function insertSupportNotificationSource({databaseClient,record}){
  if(!env.task7SupportNotificationOutboxEnabled){
    return{...await databaseClient.from("order_support_requests").insert([record]).select().single(),intentPersisted:false};
  }
  if(!env.tenantRuntimeWritesEnabled||!env.task7NotificationLeasesEnabled)return failure("SUPPORT_NOTIFICATION_OUTBOX_PREREQUISITES_REQUIRED");
  const result=await databaseClient.rpc(RPC,{p_source:record}).single();
  if(result.error){
    // The legacy route treats every 42P01 as missing support storage. A broken
    // private intent relation must instead fail closed, never report saved:false.
    const missing=["42P01","PGRST205"].includes(String(result.error.code||"").toUpperCase());
    const message=String(result.error.message||"").trim();
    const sourceMissing=/^relation "(?:public\.)?order_support_requests" does not exist(?:$|[.\s])/i.test(message)||
      /^could not find the table ['"](?:public\.)?order_support_requests['"] in the schema cache(?:$|[.\s])/i.test(message);
    if(missing&&!sourceMissing)return failure("SUPPORT_NOTIFICATION_OUTBOX_UNAVAILABLE");
    return{...result,intentPersisted:false};
  }
  const data=unwrap(result.data),source=data?.source_record,notification=data?.notification_event;
  if(!source||!notification||!identifier(source.id)||!identifier(notification.id)||!identifier(source.property_id)||
    !["tenant_id","property_id","hotel_slug"].every(key=>same(source[key],record[key])&&same(notification[key],record[key]))||
    !same(source.order_id,record.order_id)||notification.source_type!=="support_request"||notification.event_type!=="support_request_created"||
    !same(notification.source_id,source.id)||!notification.payload||typeof notification.payload!=="object"||Array.isArray(notification.payload))return failure("SUPPORT_NOTIFICATION_OUTBOX_RESULT_INVALID");
  try{publishNotificationEvent(notification);}catch{logger.warn("Support notification publication deferred to polling",{errorCode:"SUPPORT_NOTIFICATION_LOCAL_PUBLICATION_FAILED"});}
  return{data:source,error:null,intentPersisted:true};
}
module.exports={insertSupportNotificationSource};
