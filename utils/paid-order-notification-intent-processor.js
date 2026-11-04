"use strict";
const {validatePaidOrderNotificationEvent:validate,sameJson}=require("./paid-order-notification-contract");
function createPaidOrderNotificationIntentProcessor({list,deliver,ack,publish=()=>{},metrics,logger}){
  let processing=false;
  return{isProcessing:()=>processing,async processBatch({limit=25}={}){
    if(processing)return{processed:0,skipped:true};processing=true;let processed=0,failed=false;
    metrics.worker("paid_order_notification_intents",{running:true,started:true});
    try{
      const count=Number.isFinite(Number(limit))?Math.max(1,Math.min(25,Math.trunc(Number(limit)))):25,events=await list(count);
      if(!Array.isArray(events)||events.length>count)throw new Error("PAID_ORDER_NOTIFICATION_INTENT_RESULT_INVALID");
      const seen=new Set();
      for(const event of events){
        try{
          validate(event);if(seen.has(String(event.id)))continue;seen.add(String(event.id));
          try{publish(event);}catch{logger.warn("PaidOrder dashboard publication failed; polling can recover",{errorCode:"PAID_ORDER_NOTIFICATION_LOCAL_PUBLICATION_FAILED"});}
          const outcome=await deliver(event);validate(outcome);
          if(!["id","tenant_id","property_id","hotel_slug","source_type","source_id"].every(key=>String(outcome[key])===String(event[key]))||!sameJson(outcome.payload,event.payload))throw new Error("PAID_ORDER_NOTIFICATION_INTENT_SCOPE_INVALID");
          if(["sent","skipped"].includes(outcome.status)){
            if(await ack(event.id)!==true)throw new Error("PAID_ORDER_NOTIFICATION_INTENT_ACK_REJECTED");processed++;
          }else failed=true;
        }catch{failed=true;logger.warn("PaidOrder notification intent remains pending or exhausted",{errorCode:"PAID_ORDER_NOTIFICATION_INTENT_RETRY_REQUIRED"});}
      }
      return{processed,skipped:false};
    }catch{failed=true;throw new Error("PAID_ORDER_NOTIFICATION_INTENT_BATCH_FAILED");}
    finally{processing=false;metrics.worker("paid_order_notification_intents",{running:false,completed:true,failed});}
  }};
}
module.exports={createPaidOrderNotificationIntentProcessor};
