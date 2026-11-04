"use strict";
const {env}=require("../config/env"),{supabase}=require("../utils/supabase");
const logger=require("../utils/logger"),{metrics}=require("../utils/operational-metrics");
const {projectPaidOrderDeliveryEvent}=require("../utils/paid-order-notification-contract");
const {publishNotificationEvent}=require("../utils/notification-live");
const {processNotificationEventDelivery}=require("../utils/notifications");
const {createPaidOrderNotificationIntentProcessor}=require("../utils/paid-order-notification-intent-processor");
let timer=null;
async function rpc(name,args){const{data,error}=await supabase.rpc(name,args);if(error)throw error;return data;}
const processor=createPaidOrderNotificationIntentProcessor({
  list:count=>rpc("task7d_list_paid_order_notification_intents",{p_limit:count}),
  deliver:event=>processNotificationEventDelivery(event,{databaseClient:supabase,paidOrderIntentDelivery:true}),
  ack:id=>rpc("task7d_ack_paid_order_notification_intent",{p_event_id:String(id)}),
  publish:event=>publishNotificationEvent(projectPaidOrderDeliveryEvent(event,env.task7PaidOrderNotificationOutboxEnabled)),metrics,logger
});
function startPaidOrderNotificationIntentWorker(){
  const enabled=env.task7PaidOrderNotificationOutboxEnabled&&env.task7NotificationLeasesEnabled;
  metrics.worker("paid_order_notification_intents",{enabled});if(!enabled||timer)return timer;
  const run=()=>{void processor.processBatch().catch(()=>logger.warn("PaidOrder notification intent cycle failed",{errorCode:"PAID_ORDER_NOTIFICATION_INTENT_BATCH_FAILED"}));};
  timer=setInterval(run,2000);timer.unref?.();run();return timer;
}
function stopPaidOrderNotificationIntentWorker(){if(timer){clearInterval(timer);timer=null;}metrics.worker("paid_order_notification_intents",{enabled:false,running:processor.isProcessing()});}
module.exports={startPaidOrderNotificationIntentWorker,stopPaidOrderNotificationIntentWorker};
