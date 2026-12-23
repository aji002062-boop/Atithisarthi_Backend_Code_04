"use strict";

const {scope,check,plus}=require("./pos-cashier");
const {getBillFormat}=require("./room-checkout-bill");
const {createTenantMutationClient}=require("./tenant-mutation-client");
function client(db,c){
  // All bill source reads share one checked-out transaction connection.
  let tail=Promise.resolve();
  return createTenantMutationClient(c.scope,{transactionRunner:(_,work)=>{
    const result=tail.then(()=>work(db));
    tail=result.catch(()=>{});
    return result;
  }});
}
const serviceKinds=["Laundry","Minibar","Banquet"];
const sum=(rows,k)=>rows.reduce((n,r)=>plus(n,r[k]),0);
function documentNo(m,credit){
  const year=Number(m.today.slice(0,4))-(Number(m.today.slice(5,7))<4?1:0);
  const prefix=(credit?"SC":"SI")+String(year).slice(2)+String(year+1).slice(2)+"/";
  const serial=m.documents.filter(d=>d.number.startsWith(prefix)).length+1;
  check(serial<=999999999,"Invoice series exhausted.");
  return prefix+String(serial).padStart(6,"0");
}
function ready(l){
  return serviceKinds.includes(l.kind)&&(l.status==="completed"||l.status==="delivered");
}
async function issue(db,c,m,d){
  const l=m.lines.find(x=>x.id===d.line);
  check(l&&ready(l)&&!l.invoice&&l.stamp===d.stamp,"Select a delivered service or completed event without an invoice.");
  const {rows:[tax]}=await db.query(`select * from public.hotel_room_tax_settings where ${scope} for share`,c.keys);
  const fmt=await getBillFormat({supabaseClient:client(db,c),hotelSlug:c.keys[2]});
  check(tax?.is_configured,"Complete the property tax settings first.");
  const gst=!!(tax.gst_enabled&&tax.gst_registered);
  const seller={name:tax.legal_business_name||fmt.companyName,gstin:gst?tax.gstin:"",state:tax.state_code,
    address:[fmt.addressLine1,fmt.addressLine2,fmt.city,fmt.state,fmt.postalCode].filter(Boolean).join(", ")};
  check(seller.name&&seller.address,"Complete the business name and address in room bill settings first.");
  if(gst)check(/^[0-9]{2}$/.test(seller.state)&&seller.gstin?.length===15&&seller.gstin.slice(0,2)===seller.state&&tax.legal_business_name,
    "Check the registered GST identity and state.");
  else check(!l.tax&&!d.rate,"GST is not enabled for this property.");
  const company=m.companies.find(x=>x.id===d.company);
  if(d.company)check(company&&l.parts.every(p=>p.payer===company.id),"Use the company assigned to this entire charge.");
  const buyer=company?{name:company.name,address:company.address,gstin:company.gstin}:{name:d.name,address:d.address,gstin:d.gstin};
  check(buyer.name&&buyer.address,"Enter buyer name and address.",400);
  check(!buyer.gstin||gst&&buyer.gstin.length===15,"Check the buyer GSTIN and registration.",400);
  const base=l.amount-l.tax;
  check(base>0&&Math.abs(Math.round(base*d.rate/10000)-l.tax)<=1&&!!d.rate===!!l.tax,
    "Rate and included tax do not agree. Review the original charge.");
  const intra=d.place===seller.state;
  const item=m.services.find(s=>s.id===d.line)||m.banquets.find(x=>x.id===d.line);
  return {line:d.line,category:l.kind,description:l.ref,qty:item.qty||1,unit:item.qty?"unit":"event",
    gross:l.amount,tax:l.tax,base,rate:d.rate,code:d.code,place:d.place,gst,seller,buyer,
    cgst:intra?Math.floor(l.tax/2):0,sgst:intra?Math.ceil(l.tax/2):0,igst:intra?0:l.tax,
    number:documentNo(m,false),date:m.today};
}
function credit(m,d){
  const original=m.documents.find(x=>x.id===d.invoice&&!x.original);
  const l=m.lines.find(x=>x.id===original?.line);
  check(l&&l.stamp===d.stamp&&!l.credited,"Invoice already credited or changed.");
  check(!sum(l.parts,"paid"),"A collected charge needs a verified correction or return before credit.");
  const {id,at,actor,...document}=original;
  return {...document,number:documentNo(m,true),date:m.today,original:original.number,originalDate:original.date,reason:d.reason};
}
function reverse(m,d){
  const receipt=m.receipts.find(r=>r.id===d.receipt),part=receipt?.lines.find(p=>p.key===d.key);
  check(m.version===d.stamp&&part&&serviceKinds.includes(part.kind)&&!part.reversed,
    "Choose an unreversed service or banquet receipt line.");
  return {key:d.key,receipt:receipt.id,reference:receipt.reference,method:receipt.method,kind:part.kind,
    amount:part.amount,payer:part.payer,ref:part.ref,reason:d.reason};
}
function ageing(m){
  const today=Date.parse(m.today);
  for(const c of m.companies){
    const buckets={current:0,d30:0,d60:0,d90:0,older:0,unbilled:0};
    const balances=m.flat.filter(p=>p.payer===c.id&&p.due>0);
    for(const p of balances){
      const doc=m.statements.find(s=>s.number===p.statement);
      const late=doc?(today-Date.parse(doc.due))/86400000:0;
      const key=!doc?"unbilled":late<=0?"current":late<=30?"d30":late<=60?"d60":late<=90?"d90":"older";
      buckets[key]=plus(buckets[key],p.due);
    }
    c.ageing=buckets;
  }
}
module.exports={client,issue,credit,reverse,ready,ageing};
