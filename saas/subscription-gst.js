"use strict";
const {z}=require("zod");
const states=Object.freeze({
 "01":"Jammu and Kashmir","02":"Himachal Pradesh","03":"Punjab","04":"Chandigarh","05":"Uttarakhand",
 "06":"Haryana","07":"Delhi","08":"Rajasthan","09":"Uttar Pradesh","10":"Bihar","11":"Sikkim","12":"Arunachal Pradesh",
 "13":"Nagaland","14":"Manipur","15":"Mizoram","16":"Tripura","17":"Meghalaya","18":"Assam","19":"West Bengal",
 "20":"Jharkhand","21":"Odisha","22":"Chhattisgarh","23":"Madhya Pradesh","24":"Gujarat","26":"Dadra and Nagar Haveli and Daman and Diu",
 "27":"Maharashtra","29":"Karnataka","30":"Goa","31":"Lakshadweep","32":"Kerala","33":"Tamil Nadu","34":"Puducherry",
 "35":"Andaman and Nicobar Islands","36":"Telangana","37":"Andhra Pradesh","38":"Ladakh"
});
const text=(min,max)=>z.string().trim().min(min).max(max)
 .regex(/^[\p{L}\p{M}\p{N} &.,'"’@#:;()_\/+\-\u200c\u200d]+$/u).refine(s=>/[\p{L}]/u.test(s));
const address={name:text(2,100),address:text(5,160),pin:z.string().regex(/^[1-9]\d{5}$/),
 state:z.enum(Object.keys(states)),email:z.string().trim().email().max(100).optional()};
const regular={...address,mode:z.literal("regular"),gstin:z.string().trim().toUpperCase().max(15)};
const unregistered=z.object({...address,mode:z.literal("unregistered")}).strict();
const supplier=z.discriminatedUnion("mode",[unregistered,z.object({...regular,
 series:z.string().trim().toUpperCase().regex(/^[A-Z][A-Z0-9]{0,3}$/),sac:z.string().regex(/^99\d{4}$/),
 signatory:text(2,70),rateBps:z.number().int().min(1).max(10000),standard:z.literal(true)}).strict()]);
const recipient=z.discriminatedUnion("mode",[unregistered,z.object(regular).strict()]);
const scope=z.object({tenantId:z.string().uuid()}).strict();
const args={tenantId:scope.shape.tenantId,password:z.string().min(8).max(256),version:z.number().int().min(0),
 confirmed:z.literal(true)};
const save=z.discriminatedUnion("action",[
 z.object({...args,action:z.literal("supplier"),details:supplier}).strict(),
 z.object({...args,action:z.literal("recipient"),details:recipient}).strict()
]);
function validGstin(g,st){
 if(!states[st]||!g?.startsWith(st)||!/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[A-Z0-9]$/.test(g))return false;
 let sum=0;
 for(let i=0;i<14;i++){
   const n=parseInt(g[i],36)*(i%2+1);
   sum+=Math.floor(n/36)+n%36;
 }
 return parseInt(g[14],36)===(36-sum%36)%36;
}
function parse(body){
 const input=save.parse(body);
 const d=input.details;
 if(d.mode==="regular"&&!validGstin(d.gstin,d.state))throw Object.assign(new Error("Registration"),{code:"TASK8_GST_NUMBER",status:400});
 return input;
}
function totals(net,bps,from,to){
 const tax=Number((BigInt(net)*BigInt(bps)+5000n)/10000n);
 const local=["04","26","31","35","38"].includes(from)?"utgst":"sgst";
 const taxes=from===to?{cgst:Math.floor(tax/2),[local]:Math.ceil(tax/2)}:{igst:tax};
 return {tax,total:net+tax,taxes};
}
// Preview has no serial, invoice row, receipt, real identifiers or provider call.
function preview(settings,plan){
 let {supplier,recipient}=settings;
 const example=!plan;
 if(example){
   supplier={name:"Example Software Services",address:"12 Sample Road, Bhopal",state:"23",pin:"462001",mode:"regular",
     gstin:"23XXXXXXXXXXXXX",sac:"99XXXX",rateBps:1800,signatory:"Sample signatory"};
   recipient={name:"Demo Hotel",address:"20 Sample Street, Indore",state:"23",pin:"452001",mode:"unregistered"};
   plan={name:"Example monthly plan",currency:"INR",amountMinor:100000,interval:"month",taxBps:1800,taxReviewed:true};
 }
 if(supplier?.mode!=="regular"||!recipient||supplier.gstin===recipient.gstin||
   !plan.taxReviewed||plan.taxBps!==supplier.rateBps||plan.currency!=="INR"||!Number.isSafeInteger(plan.amountMinor)||
   plan.amountMinor<=0||plan.retiredAt)throw Object.assign(new Error("Review billing"),{code:"TASK8_GST_RATE",status:409});
 const net=plan.amountMinor,{tax,total,taxes}=totals(net,plan.taxBps,supplier.state,recipient.state);
 return {kind:"invoice",preview:true,example,paid:false,issued:new Date(),credit:0,currency:"INR",plan:plan.name,
   net,tax,total,taxBps:plan.taxBps,interval:plan.interval,gst:{supplier,recipient,taxes}};
}
function check(data){
 const {supplier,recipient,taxes,serial}=data.gst;
 const rate=supplier.rateBps;
 const expected=totals(data.net,rate,supplier.state,recipient.state);
 if(data.kind!=="invoice"||data.currency!=="INR"||!Number.isSafeInteger(data.net)||data.net<=0||
    !Number.isSafeInteger(rate)||rate<=0||rate!==data.taxBps||data.tax<=0||data.total!==expected.total||data.tax!==expected.tax||
    Object.keys(taxes).length!==Object.keys(expected.taxes).length||Object.keys(expected.taxes).some(k=>taxes[k]!==expected.taxes[k])||
    !states[supplier.state]||!states[recipient.state]||(!data.preview&&(!data.paid||!serial||serial.length>16||
    !validGstin(supplier.gstin,supplier.state)||(recipient.mode==="regular"&&!validGstin(recipient.gstin,recipient.state)))))
   throw Error("Inconsistent tax invoice");
}
module.exports={states,parse,validGstin,scope,preview,totals,check};
