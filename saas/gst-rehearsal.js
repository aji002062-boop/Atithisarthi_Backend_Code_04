"use strict";
const {randomUUID}=require("node:crypto");
const {isDeepStrictEqual}=require("node:util");
const {check,totals}=require("./subscription-gst");

function requireQA(condition){
  if(!condition)throw Object.assign(new Error("GST rehearsal unavailable"),{code:"TASK8_GST_REHEARSAL",status:409});
}

// Only the existing term preview calls this inside its rollback boundary.
// No submitted amount, address, tax ID, receipt, or plan overrides are accepted.
async function stage(client,session,before,authorized){
  const {tenant:t,subscription:s,release}=before;
  const p=s.contract;
  requireQA(t.managed===true && /^qa-/.test(t.propertySlug) && /\bQA\b/i.test(t.displayName) &&
    t.privateClient===true && t.legacyEnrolled===false && t.commercialActivation===false &&
    t.isPubliclyActive===false && t.state==="suspended" && release.publicEnabled===false &&
    !release.releaseDomain && before.invoices.length===0 && s.status==="expired" &&
    s.recordedStatus==="trialing" && p?.currency==="INR" && p.taxReviewed===true &&
    p.interval==="month" && Number.isSafeInteger(p.amountMinor) && p.amountMinor>=100 && p.amountMinor<=10000000);
  // Bind every call to the same physical connection as the term, including
  // the normal session and grant checks used by the billing and PDF routes.
  const store=require("./store").createSaasStore(work=>work(client));
  const req={authSession:session},tenantId=t.tenantId;
  const profile=()=>store.legalBilling(req,{tenantId});
  const plans=async()=> (await store.execute(req,{operation:"plans.list",payload:{}})).plans;
  const empty=state=>state.supplier===null && state.recipient===null &&
    state.supplierVersion===0 && state.recipientVersion===0 && state.issued.length===0;
  requireQA(empty(await profile()));
  const rate=1800;
  const derived=totals(p.amountMinor,rate,"23","23");
  const plan=await authorized("plans.create",JSON.stringify({
    name:"QA software plan",code:"gst-qa-"+randomUUID(),currency:"INR",amountMinor:p.amountMinor,
    interval:p.interval,taxBps:rate,taxReviewed:true,trialDays:0,graceDays:p.graceDays,
    limits:p.limits,capabilities:p.capabilities
  }));
  requireQA(plan.planVersionId && plan.taxBps===rate && plan.amountMinor===p.amountMinor);
  const save=(action,version,details)=>store.legalBilling(req,{tenantId,action,version,details});
  const supplier={name:"Fictional QA Software",mode:"regular",address:"Sample Road, Bhopal",state:"23",
    pin:"462001",gstin:"23AAAAA0000A1ZA",sac:"998313",series:"TEST",rateBps:rate,signatory:"QA only",standard:true};
  const recipient={name:t.displayName,mode:"regular",address:"Sample Street, Indore",state:"23",pin:"452001",gstin:"23BBBBB0000B1Z1"};
  await save("supplier",0,supplier);
  await save("recipient",0,recipient);
  const records=[];
  const document=invoiceId=>store.founderDocument(req,{tenantId,invoiceId});
  async function capture(invoiceId){
    const current=await document(invoiceId);
    check(current);
    const first=records.length===0;
    requireQA(current.gst.serial.startsWith("TEST/") && current.net===p.amountMinor &&
      current.total===derived.total && current.gst.recipient.state===(first?"23":"27") &&
      isDeepStrictEqual(current.gst.taxes,first?derived.taxes:{igst:derived.tax}));
    records.push({invoiceId,current});
    if(first){
      await save("recipient",1,{...recipient,address:"Sample Street, Mumbai",state:"27",pin:"400001",gstin:"27BBBBB0000B1ZT"});
    }else{
      const previous=records[0];
      requireQA(previous.invoiceId!==invoiceId && previous.current.gst.serial!==current.gst.serial &&
        isDeepStrictEqual(await document(previous.invoiceId),previous.current));
      const register=(await profile()).issued;
      requireQA(register.length===2 && records.every(r=>register.some(row=>row.id===r.invoiceId &&
        row.number===r.current.gst.serial && row.total===r.current.total && row.tax===r.current.tax)));
    }
  }
  async function verifyRollback(){
    requireQA(records.length===2 && empty(await profile()) &&
      !(await plans()).some(x=>x.planVersionId===plan.planVersionId));
    return records.map(x=>x.current);
  }
  return {planVersionId:plan.planVersionId,amountMinor:derived.total,capture,verifyRollback};
}

// Render only once the rollback and post-checks have succeeded. Never return
// the internal billing snapshots or an unmarked copy to the browser.
async function response(result){
  const {gstRecords,...summary}=result;
  requireQA(summary.rolledBack===true && summary.customerCharged===false && summary.duplicateBlocked===true &&
    gstRecords?.length===2);
  const {render}=require("./founder-documents");
  const samples=[];
  for(const record of gstRecords){
    const copy=async duplicate=>(await render({...record,duplicate,rehearsal:true})).toString("base64");
    samples.push({serial:record.gst.serial,taxes:record.gst.taxes,net:record.net,total:record.total,
      original:await copy(false),supplier:await copy(true)});
  }
  return {...summary,samples};
}
module.exports={stage,response};
