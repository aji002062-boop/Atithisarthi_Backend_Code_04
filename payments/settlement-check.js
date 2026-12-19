"use strict";
const {createHash}=require("node:crypto");
const {z}=require("zod");
const schema=z.object({
  intentId:z.string().uuid(),
  day:z.string().regex(/^20\d\d-\d\d-\d\d$/).refine(s=>{
    const time=Date.parse(s);
    return Number.isFinite(time)&&new Date(time).toISOString().slice(0,10)===s&&time<=Date.now()+19800000;
  }),
  bankCreditMinor:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  utrDigest:z.string().regex(/^[a-f0-9]{64}$/)
}).strict();

// Merchant-wide rows stay inside the server. The guest payment is one
// component, whereas the statement credit must match the entire payout.
async function compareSettlement(i,adapter,input) {
  const rows=[];
  for(let skip=0;skip<500;skip+=100) {
    const page=await adapter.settlementPage(input.day,skip);
    rows.push(...page.filter(r=>r.type==="payment"&&r.entity_id===i.provider_payment_id));
    if(page.length<100)break;
    if(skip===400)return false;
  }
  const [p]=rows;
  if(rows.length!==1||p.settled!==true||p.on_hold!==false||p.order_id!==i.provider_order_id||
    p.amount!==Number(i.expected_amount_minor)||p.currency!=="INR"||!/^setl_[A-Za-z0-9]+$/.test(p.settlement_id)||
    typeof p.settlement_utr!=="string"||!p.settlement_utr.trim())return false;
  const payout=await adapter.settlementById(p.settlement_id);
  return payout.id===p.settlement_id && payout.status==="processed" && payout.currency==="INR" &&
    payout.amount===input.bankCreditMinor && payout.utr===p.settlement_utr &&
    createHash("sha256").update(payout.utr.trim().toUpperCase()).digest("hex")===input.utrDigest;
}
module.exports={schema,compareSettlement};
