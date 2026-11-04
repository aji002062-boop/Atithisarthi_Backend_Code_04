"use strict";
const {env}=require("../config/env"),{supabase}=require("../utils/supabase");
const logger=require("../utils/logger"),{metrics}=require("../utils/operational-metrics");
const {publishNotificationEvent}=require("../utils/notification-live");
const {processNotificationEventDelivery}=require("../utils/notifications");
const {projectTestimonialDeliveryEvent}=require("../utils/testimonial-delivery-projection");
const {createTestimonialNotificationIntentProcessor}=require("../utils/testimonial-notification-intent-processor");
let timer=null;
async function rpc(name,args){const{data,error}=await supabase.rpc(name,args);if(error)throw error;return data;}
const processor=createTestimonialNotificationIntentProcessor({
  list:count=>rpc("task7d_list_testimonial_notification_intents",{p_limit:count}),
  deliver:event=>processNotificationEventDelivery(event,{databaseClient:supabase,testimonialIntentDelivery:true}),
  ack:id=>rpc("task7d_ack_testimonial_notification_intent",{p_event_id:String(id)}),
  publish:event=>publishNotificationEvent(projectTestimonialDeliveryEvent(event,env.task7TestimonialNotificationOutboxEnabled)),metrics,logger
});
function startTestimonialNotificationIntentWorker(){
  const enabled=env.task7TestimonialNotificationOutboxEnabled&&env.task7NotificationLeasesEnabled&&env.tenantRuntimeWritesEnabled;
  metrics.worker("testimonial_notification_intents",{enabled});if(!enabled||timer)return timer;
  const run=()=>{void processor.processBatch().catch(()=>logger.warn("Testimonial notification intent cycle failed",{errorCode:"TESTIMONIAL_NOTIFICATION_INTENT_BATCH_FAILED"}));};
  timer=setInterval(run,2000);timer.unref?.();run();return timer;
}
function stopTestimonialNotificationIntentWorker(){if(timer){clearInterval(timer);timer=null;}metrics.worker("testimonial_notification_intents",{enabled:false,running:processor.isProcessing()});}
module.exports={startTestimonialNotificationIntentWorker,stopTestimonialNotificationIntentWorker};
