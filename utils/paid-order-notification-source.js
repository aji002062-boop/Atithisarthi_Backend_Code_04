"use strict";
const {env}=require("../config/env");
const {UUID,object,validatePaidOrderNotificationEvent}=require("./paid-order-notification-contract");
const RPC="task7d_finalize_captured_payment_with_intent";
async function finalizeCapturedPaymentWithNotificationIntent({databaseClient,intent,request}){
 if(!env.task7PaidOrderNotificationOutboxEnabled||!env.task7NotificationLeasesEnabled)throw Error("PAID_ORDER_NOTIFICATION_PREREQUISITES_REQUIRED");
 if(!UUID.test(intent?.id||"")||request.p_intent_id!==intent.id)throw Error("PAID_ORDER_NOTIFICATION_SOURCE_INVALID");
 const result=await databaseClient.rpc(RPC,request);if(result.error)throw result.error;
 let value=result.data;if(Array.isArray(value)){if(value.length!==1)throw Error("PAID_ORDER_NOTIFICATION_RESULT_INVALID");value=value[0];}value=value?.[RPC]||value;
 if(!object(value)||value.ok!==true||typeof value.idempotent!=="boolean"||typeof value.orderUpdated!=="boolean"||typeof value.notification_intent_persisted!=="boolean"||!["PAID","PARTIALLY_REFUNDED","REFUNDED"].includes(value.status)||(value.idempotent&&value.orderUpdated)||(!value.idempotent&&value.status!=="PAID"))throw Error("PAID_ORDER_NOTIFICATION_RESULT_INVALID");
 const {notification_intent_persisted:persisted,notification_disposition:disposition,notification_event:event,...data}=value;
 if(!data.idempotent&&data.orderUpdated){
  if(!persisted||!["READY","HISTORICAL_EXCLUDED"].includes(disposition))throw Error("PAID_ORDER_NOTIFICATION_RESULT_INVALID");
  // Historical rows may have a legacy NULL dedupe key. They are never sent.
  if(disposition==="READY")validatePaidOrderNotificationEvent(event);
  if(!object(event)||String(event.source_id)!==String(intent.business_order_id)||String(event.tenant_id)!==String(intent.tenant_id)||String(event.property_id)!==String(intent.property_id)||event.hotel_slug!==intent.hotel_slug)throw Error("PAID_ORDER_NOTIFICATION_SCOPE_INVALID");
 }else if(persisted||disposition!==null||event!==null)throw Error("PAID_ORDER_NOTIFICATION_RESULT_INVALID");
 return data;
}
module.exports={finalizeCapturedPaymentWithNotificationIntent,RPC};
