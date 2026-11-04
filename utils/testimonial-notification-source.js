"use strict";
const {env}=require("../config/env");
const {publishNotificationEvent}=require("./notification-live");
const {projectTestimonialDeliveryEvent}=require("./testimonial-delivery-projection");
const logger=require("./logger");
const RPC="task7d_create_testimonial_source_with_intent",MAX_SAFE=BigInt(Number.MAX_SAFE_INTEGER);
const failure=code=>({data:null,error:{code,message:code},intentPersisted:false});
const same=(left,right)=>String(left)===String(right);
const identifier=value=>{
  if(typeof value==="number")return Number.isSafeInteger(value)&&value>0;
  return typeof value==="string"&&/^[1-9]\d*$/.test(value)&&value.length<=19&&(value.length<19||value<="9223372036854775807");
};
function unwrap(value){if(Array.isArray(value)){if(value.length!==1)return null;value=value[0];}return value?.[RPC]||value;}
function minimalPayload(payload,sourceId){
  if(!payload||typeof payload!=="object"||Array.isArray(payload)||Object.keys(payload).sort().join("\0")!=="approvalStatus\0testimonialId"||payload.approvalStatus!=="pending_approval")return false;
  if(identifier(payload.testimonialId))return same(payload.testimonialId,sourceId);
  return typeof payload.testimonialId==="number"&&Number.isInteger(payload.testimonialId)&&!Number.isSafeInteger(payload.testimonialId)&&BigInt(String(sourceId))>MAX_SAFE&&Number(sourceId)===payload.testimonialId;
}
async function insertTestimonialNotificationSource({databaseClient,record}){
  if(!env.task7TestimonialNotificationOutboxEnabled){
    return{...await databaseClient.from("testimonials").insert([record]).select().single(),intentPersisted:false};
  }
  if(!env.tenantRuntimeWritesEnabled||!env.task7NotificationLeasesEnabled)return failure("TESTIMONIAL_NOTIFICATION_OUTBOX_PREREQUISITES_REQUIRED");
  const result=await databaseClient.rpc(RPC,{p_source:record}).single();
  if(result.error){
    // The legacy route classifies every 42P01 as absent review storage. Keep
    // that503 only for the actual source relation, not broken private state.
    const missing=["42P01","PGRST205"].includes(String(result.error.code||"").toUpperCase()),message=String(result.error.message||"").trim();
    const sourceMissing=/^relation "(?:public\.)?testimonials" does not exist(?:$|[.\s])/i.test(message)||/^could not find the table ['"](?:public\.)?testimonials['"] in the schema cache(?:$|[.\s])/i.test(message);
    if(missing&&sourceMissing)return{...result,intentPersisted:false};
    // The legacy classifier also inspects free-form cache/relation text. Any
    // other RPC failure must stay a server error, including PGRST202.
    return failure("TESTIMONIAL_NOTIFICATION_OUTBOX_UNAVAILABLE");
  }
  const data=unwrap(result.data),source=data?.source_record,notification=data?.notification_event;
  if(!source||!notification||!identifier(source.id)||!identifier(source.property_id)||!identifier(notification.id)||
    !["tenant_id","property_id","hotel_slug"].every(key=>same(source[key],record[key])&&same(notification[key],record[key]))||
    source.is_approved!==false||source.is_active!==true||source.is_archived!==false||source.avatar_url!==""||source.sort_order!==0||
    !["guest_name","guest_role","review_text"].every(key=>source[key]===record[key])||source.star_rating!==record.star_rating||
    notification.source_type!=="testimonial"||notification.event_type!=="testimonial_submitted"||!same(notification.source_id,source.id)||notification.status!=="pending"||
    !minimalPayload(notification.payload,notification.source_id))return failure("TESTIMONIAL_NOTIFICATION_OUTBOX_RESULT_INVALID");
  // Keep the ordinary public response's numeric ID. Large IDs cross the JSON
  // boundary losslessly, while the canonical legacy database payload is intact.
  const responseId=BigInt(String(source.id))<=MAX_SAFE?Number(source.id):String(source.id);
  try{publishNotificationEvent(projectTestimonialDeliveryEvent(notification,true));}catch{logger.warn("Testimonial notification publication deferred to polling",{errorCode:"TESTIMONIAL_NOTIFICATION_LOCAL_PUBLICATION_FAILED"});}
  return{data:{...source,id:responseId},error:null,intentPersisted:true};
}
module.exports={insertTestimonialNotificationSource};
