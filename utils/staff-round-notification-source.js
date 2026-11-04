"use strict";
const {env}=require("../config/env");
const {publishNotificationEvent}=require("./notification-live");
const logger=require("./logger");
const RPC="task7d_add_staff_round_with_intent",LEGACY_RPC="add_staff_items_to_active_order";
const {identifier,same,sameJson,object,validPresentation,staffRoundNotificationPayload,stripStaffOrderItemFinancials,validateStaffRoundNotificationEvent}=require("./staff-round-notification-contract");
const failure=code=>({data:null,error:{code,message:code},intentPersisted:false});
function unwrap(value){if(Array.isArray(value)){if(value.length!==1)return null;value=value[0];}return value?.[RPC]||value;}
async function addStaffRoundWithNotificationIntent({databaseClient,request,presentation}){
  if(!env.task7StaffRoundNotificationOutboxEnabled)return{...await databaseClient.rpc(LEGACY_RPC,request),intentPersisted:false};
  if(!env.tenantRuntimeWritesEnabled||!env.task7NotificationLeasesEnabled)return failure("STAFF_ROUND_NOTIFICATION_OUTBOX_PREREQUISITES_REQUIRED");
  if(!validPresentation(presentation))return failure("STAFF_ROUND_NOTIFICATION_OUTBOX_PRESENTATION_INVALID");
  const result=await databaseClient.rpc(RPC,{p_request:request,p_presentation:presentation}).single();
  if(result.error){
    const missing=["42P01","PGRST205"].includes(String(result.error.code||"").trim().toUpperCase()),message=String(result.error.message||"").trim();
    const sourceMissing=/^relation "(?:public\.)?order_rounds" does not exist(?:$|[.\s])/i.test(message)||/^could not find the table ['"](?:public\.)?order_rounds['"] in the schema cache(?:$|[.\s])/i.test(message);
    return missing&&sourceMissing?{...result,intentPersisted:false}:failure("STAFF_ROUND_NOTIFICATION_OUTBOX_UNAVAILABLE");
  }
  const value=unwrap(result.data);
  if(!object(value)||typeof value.ok!=="boolean"||typeof value.notification_intent_persisted!=="boolean")return failure("STAFF_ROUND_NOTIFICATION_OUTBOX_RESULT_INVALID");
  const {notification_intent_persisted:intentPersisted,notification_event:notification,...data}=value;
  if(!data.ok||data.duplicate===true){
    if(intentPersisted!==false||notification!=null)return failure("STAFF_ROUND_NOTIFICATION_OUTBOX_RESULT_INVALID");
    return{data,error:null,intentPersisted:false};
  }
  if(data.duplicate!==false||intentPersisted!==true||!object(data.order)||!object(data.round)||!identifier(data.order.id)||!identifier(data.round.id)||!identifier(data.round.property_id)||
    !same(data.order.id,request.p_order_id)||!same(data.round.order_id,request.p_order_id)||!same(data.order.hotel_slug,request.p_hotel_slug)||!same(data.round.hotel_slug,request.p_hotel_slug))return failure("STAFF_ROUND_NOTIFICATION_OUTBOX_RESULT_INVALID");
  try{
    validateStaffRoundNotificationEvent(notification);
    if(!["tenant_id","property_id","hotel_slug"].every(key=>same(notification[key],data.order[key])&&same(notification[key],data.round[key]))||!same(notification.source_id,request.p_order_id)||notification.status!=="pending"||
      !sameJson(notification.payload,staffRoundNotificationPayload({request,presentation,round:data.round})))return failure("STAFF_ROUND_NOTIFICATION_OUTBOX_RESULT_INVALID");
  }catch{return failure("STAFF_ROUND_NOTIFICATION_OUTBOX_RESULT_INVALID");}
  try{publishNotificationEvent(notification);}catch{logger.warn("Staff-round notification publication deferred to polling",{errorCode:"STAFF_ROUND_NOTIFICATION_LOCAL_PUBLICATION_FAILED"});}
  return{data,error:null,intentPersisted:true};
}
module.exports={addStaffRoundWithNotificationIntent,staffRoundNotificationPayload,stripStaffOrderItemFinancials,validateStaffRoundNotificationEvent};
