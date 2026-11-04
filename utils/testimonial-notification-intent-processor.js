"use strict";
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const identifier=value=>typeof value==="number"?Number.isSafeInteger(value)&&value>0:typeof value==="string"&&/^[1-9]\d*$/.test(value)&&value.length<=19&&(value.length<19||value<="9223372036854775807");
function validate(event){
  if(!event||!identifier(event.id)||!identifier(event.property_id)||!UUID.test(event.tenant_id||"")||event.source_type!=="testimonial"||
    typeof event.hotel_slug!=="string"||!event.hotel_slug||event.hotel_slug.trim()!==event.hotel_slug||!identifier(event.source_id)||event.event_type!=="testimonial_submitted"||
    !event.payload||typeof event.payload!=="object"||Array.isArray(event.payload)||Object.keys(event.payload).sort().join("\0")!=="approvalStatus\0testimonialId"||event.payload.approvalStatus!=="pending_approval")throw new Error("TESTIMONIAL_NOTIFICATION_INTENT_SCOPE_INVALID");
  const value=event.payload.testimonialId;
  if(identifier(value)){if(String(value)!==String(event.source_id))throw new Error("TESTIMONIAL_NOTIFICATION_INTENT_SCOPE_INVALID");}
  else if(typeof value!=="number"||!Number.isInteger(value)||Number.isSafeInteger(value)||BigInt(String(event.source_id))<=BigInt(Number.MAX_SAFE_INTEGER)||Number(event.source_id)!==value)throw new Error("TESTIMONIAL_NOTIFICATION_INTENT_SCOPE_INVALID");
}
function createTestimonialNotificationIntentProcessor({list,deliver,ack,publish=()=>{},metrics,logger}){
  let processing=false;
  return{isProcessing:()=>processing,async processBatch({limit=25}={}){
    if(processing)return{processed:0,skipped:true};processing=true;let processed=0,failed=false;
    metrics.worker("testimonial_notification_intents",{running:true,started:true});
    try{
      const count=Number.isFinite(Number(limit))?Math.max(1,Math.min(25,Math.trunc(Number(limit)))):25,events=await list(count);
      if(!Array.isArray(events)||events.length>count)throw new Error("TESTIMONIAL_NOTIFICATION_INTENT_RESULT_INVALID");
      const seen=new Set();
      for(const event of events){
        try{
          validate(event);if(seen.has(String(event.id)))continue;seen.add(String(event.id));
          try{publish(event);}catch{logger.warn("Testimonial dashboard publication failed; polling can recover",{errorCode:"TESTIMONIAL_NOTIFICATION_LOCAL_PUBLICATION_FAILED"});}
          const outcome=await deliver(event);validate(outcome);
          if(!["id","tenant_id","property_id","hotel_slug","source_type","source_id"].every(key=>String(outcome[key])===String(event[key])))throw new Error("TESTIMONIAL_NOTIFICATION_INTENT_SCOPE_INVALID");
          if(["sent","skipped"].includes(outcome.status)){
            if(await ack(event.id)!==true)throw new Error("TESTIMONIAL_NOTIFICATION_INTENT_ACK_REJECTED");processed++;
          }else failed=true;
        }catch{failed=true;logger.warn("Testimonial notification intent remains pending or exhausted",{errorCode:"TESTIMONIAL_NOTIFICATION_INTENT_RETRY_REQUIRED"});}
      }
      return{processed,skipped:false};
    }catch{failed=true;throw new Error("TESTIMONIAL_NOTIFICATION_INTENT_BATCH_FAILED");}
    finally{processing=false;metrics.worker("testimonial_notification_intents",{running:false,completed:true,failed});}
  }};
}
module.exports={createTestimonialNotificationIntentProcessor};
