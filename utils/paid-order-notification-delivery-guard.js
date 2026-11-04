"use strict";
const {env}=require("../config/env"),{supabase}=require("./supabase");
const {identifier,UUID,object}=require("./paid-order-notification-contract");
async function assertPaidOrderNotificationAdmission(event){
 if(!env.task7PaidOrderNotificationOutboxEnabled||event?.source_type!=="order")return;
 if(!env.task7NotificationLeasesEnabled)throw Error("PAID_ORDER_NOTIFICATION_SHARED_GATE_REQUIRED");
 if(!identifier(event.id)||!identifier(event.property_id)||!identifier(event.source_id)||!UUID.test(event.tenant_id||"")||typeof event.hotel_slug!=="string"||!event.hotel_slug||event.hotel_slug.trim()!==event.hotel_slug)throw Error("PAID_ORDER_NOTIFICATION_SCOPE_INVALID");
 const {data,error}=await supabase.rpc("task7d_paid_order_delivery_admission",{p_event_id:String(event.id),p_tenant_id:event.tenant_id,p_property_id:String(event.property_id),p_hotel_slug:event.hotel_slug,p_source_id:String(event.source_id)});
 if(error||!object(data)||Object.keys(data).length!==1||typeof data.admission!=="string")throw Error("PAID_ORDER_NOTIFICATION_ADMISSION_UNAVAILABLE");
 if(!["unmanaged","ready"].includes(data.admission))throw Error(["historical_excluded","pending_payment","not_admitted","disabled"].includes(data.admission)?"PAID_ORDER_NOTIFICATION_"+data.admission.toUpperCase():"PAID_ORDER_NOTIFICATION_ADMISSION_INVALID");
 return data.admission;
}
module.exports={assertPaidOrderNotificationAdmission};
