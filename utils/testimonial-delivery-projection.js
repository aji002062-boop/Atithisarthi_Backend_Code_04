"use strict";
// Read-boundary projection only. The existing trigger's JSONB card is immutable
// here: safe IDs retain their original type, large IDs use canonical source_id.
const MAX_SAFE=BigInt(Number.MAX_SAFE_INTEGER),MAX_ID=9223372036854775807n;
const invalid=()=>Object.assign(new Error("TESTIMONIAL_DELIVERY_PAYLOAD_INVALID"),{code:"TESTIMONIAL_DELIVERY_PAYLOAD_INVALID"});
function projectTestimonialDeliveryEvent(event,enabled=false){
  if(!enabled||event?.source_type!=="testimonial")return event;
  const value=event.source_id;
  if((typeof value!=="string"&&typeof value!=="number")||(typeof value==="number"&&!Number.isSafeInteger(value)))throw invalid();
  const sourceId=String(value);if(!/^[1-9]\d{0,18}$/.test(sourceId))throw invalid();
  const numeric=BigInt(sourceId);if(numeric>MAX_ID||event.event_type!=="testimonial_submitted")throw invalid();
  const payload=event.payload;
  if(!payload||typeof payload!=="object"||Array.isArray(payload)||Object.keys(payload).sort().join("\0")!=="approvalStatus\0testimonialId"||payload.approvalStatus!=="pending_approval")throw invalid();
  const id=payload.testimonialId;
  if(!((typeof id==="number"&&Number.isInteger(id)&&id===Number(sourceId))||(typeof id==="string"&&id===sourceId)))throw invalid();
  if(numeric<=MAX_SAFE||typeof id==="string")return event;
  return{...event,payload:{...payload,testimonialId:sourceId}};
}
module.exports={projectTestimonialDeliveryEvent};
