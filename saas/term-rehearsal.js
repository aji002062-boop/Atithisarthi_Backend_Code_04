"use strict";
const {randomUUID}=require("node:crypto");
const {z}=require("zod");

// A preview can only exercise the same grant-checked procedure as a real
// private term. No supplied receipt, idempotency key or proof is accepted.
const input=z.union([z.object({
  tenantId:z.string().uuid(),contractId:z.string().uuid(),includeGst:z.literal(true),password:z.string().min(8).max(256)
}).strict(),z.object({
  tenantId:z.string().uuid(),contractId:z.string().uuid(),planVersionId:z.string().uuid(),
  amountMinor:z.number().int().positive().max(2000000000000),
  includePrivateReview:z.boolean().optional(),includeQaReceipt:z.literal(true).optional(),
  password:z.string().min(8).max(256)
}).strict().refine(x=>!(x.includePrivateReview && x.includeQaReceipt))]);
function ensure(ok) {
  if (!ok) throw Object.assign(new Error("Invalid subscription preview"),{code:"TASK8_CONTRACT_CONFLICT"});
}
async function previewTerms(client,session,selection,guard=false) {
  const {tenantId}=selection;
  let {planVersionId,amountMinor}=selection;
  let gst,receipt,store;
  const auth=[session.session_id,session.version];
  const op="subscriptions.change";
  const execute="select saas_control.execute($1::uuid,$2::bigint,$3::text,$4::jsonb,$5::text,$6::text) as result";
  const read=async()=> (await client.query(execute,[...auth,"tenants.get",JSON.stringify({tenantId}),null,null])).rows[0].result;
  const before=await read();
  ensure(before.tenant?.tenantId===tenantId && before.tenant.privateClient===true &&
    before.tenant.isPubliclyActive===false && before.subscription?.contractId===selection.contractId);
  if(selection.includeQaReceipt){
    const {tenant:t,subscription:s}=before;
    const p=s.contract;
    ensure(!selection.includePrivateReview && !selection.includeGst && t.managed===true &&
      /^qa-/.test(t.propertySlug) && /\bQA\b/i.test(t.displayName) && t.legacyEnrolled===false &&
      t.state==="approved_for_test" && t.commercialActivation===false && before.release?.publicEnabled===false &&
      !before.release.releaseDomain && before.invoices?.length===0 && before.domains?.length===0 &&
      s.status==="trialing" && s.recordedStatus==="trialing" && p?.planVersionId===planVersionId &&
      p.taxReviewed===true && p.taxBps===0 && p.currency==="INR" && p.amountMinor===amountMinor);
    // All reads use the same grant-checked transaction as the paid term.
    store=require("./store").createSaasStore(work=>work(client));
    const billing=await store.legalBilling({authSession:session},{tenantId});
    ensure(billing.supplier?.mode==="unregistered" && billing.issued.length===0);
  }
  await client.query("SAVEPOINT private_term_preview");
  const terms=[];
  let duplicateBlocked=false,privateReview=null;
  try {
    if (guard) await client.query("select saas_provider_review_test.assert_contract_change($1::uuid,$2::bigint,$3::text,$4::uuid)",[...auth,op,tenantId]);
    async function authorized(operation,payload) {
      const proof=(await client.query("select saas_control.issue_stepup($1::uuid,$2::bigint,$3::text,$4::jsonb) as result",
        [...auth,operation,payload])).rows[0].result.token;
      return (await client.query(execute,[...auth,operation,payload,randomUUID(),proof])).rows[0].result;
    }
    if(selection.includeGst){
      ensure(!selection.includePrivateReview);
      gst=await require("./gst-rehearsal").stage(client,session,before,authorized);
      ({planVersionId,amountMinor}=gst);
    }
    let contractId=selection.contractId;
    const apply=async reference=>{
      const payload=JSON.stringify({tenantId,planVersionId,contractId,amountMinor,reference,
        method:"bank",reason:"Private subscription preview only. No funds received.",confirmed:true,mode:"offline"});
      const data=await authorized(op,payload);
      ensure(data?.tenantId===tenantId && data.customerCharged===false && data.contractId &&
        data.invoiceId && data.number && Number(data.totalMinor)===amountMinor &&
        Date.parse(data.periodEndsAt)>Date.parse(data.periodStart));
      if(gst)await gst.capture(data.invoiceId);
      if(store && !receipt){
        receipt=await store.founderDocument({authSession:session},{tenantId,invoiceId:data.invoiceId});
        ensure(receipt?.kind==="invoice" && receipt.paid===true && !receipt.gst &&
          receipt.business===before.tenant.displayName && receipt.plan===before.subscription.contract.name &&
          receipt.number===data.number && receipt.tax===0 && receipt.taxBps===0 && receipt.currency==="INR" &&
          receipt.method==="bank" && receipt.reference?.toLowerCase()===reference.slice(-4).toLowerCase() &&
          receipt.net===amountMinor && receipt.total===amountMinor && receipt.credit===0 &&
          Date.parse(receipt.start)===Date.parse(data.periodStart) && Date.parse(receipt.end)===Date.parse(data.periodEndsAt));
      }
      contractId=data.contractId;
      terms.push({periodStart:data.periodStart,periodEndsAt:data.periodEndsAt,totalMinor:amountMinor});
    };
    const first="preview-"+randomUUID();
    await apply(first);
    await client.query("SAVEPOINT duplicate_preview");
    try { await apply(first); }
    catch(e) {
      if(e.code!=="23505" || e.constraint!=="private_receipt_reference") throw e;
      await client.query("ROLLBACK TO SAVEPOINT duplicate_preview");
      duplicateBlocked=true;
    }
    ensure(duplicateBlocked);
    await apply("preview-"+randomUUID());
    const during=await read();
    ensure(during.subscription.contractId===contractId && during.subscription.recordedStatus==="paid_active" &&
      during.invoices.length===before.invoices.length+2 &&
      during.tenant.state===before.tenant.state && Date.parse(terms[0].periodEndsAt)===Date.parse(terms[1].periodStart));
    if(selection.includePrivateReview) {
      ensure(during.release.publicEnabled===false && during.readiness.configurationReady===true &&
        during.readiness.subscriptionEligible===true && during.operations.ownerVerified===true);
      let current=during;
      const transition=async(state,action,settings={})=>{
        const payload={tenantId,state,revision:current.tenant.revision,reason:"Private lifecycle rehearsal. Discard all preview changes."};
        if(action)payload.release={propertyId:before.tenant.propertyId,action,...settings};
        await authorized("lifecycle.transition",JSON.stringify(payload));
        current=await read();
        ensure(current.tenant.state===state && current.tenant.isPubliclyActive===false && current.tenant.privateClient===true &&
          current.tenant.propertyId===before.tenant.propertyId && current.subscription.contractId===contractId &&
          current.release.reviewed===(action==="review"));
      };
      if(current.tenant.state!=="suspended")await transition("suspended");
      await transition("approved_for_test");
      if(current.release.website) {
        // A transaction-local claim only. No DNS, HTTPS or customer traffic.
        const claim=JSON.stringify({tenantId,propertyId:before.tenant.propertyId,
          hostname:"preview-"+randomUUID()+".servehotels.xyz",kind:"platform"});
        const {domainId,dnsChanged,tlsReady}=(await client.query(execute,[...auth,"domains.claim",claim,randomUUID(),null])).rows[0].result;
        ensure(domainId && dnsChanged===false && tlsReady===false);
        const ordering=current.release.food===true;
        await transition("approved_for_test","channels",{domainId,ordering});
        ensure(current.release.releaseDomain===domainId && current.release.orderingRequested===ordering &&
          current.release.ownershipFresh===false && current.release.publicEnabled===false);
        await transition("approved_for_test","review");
        await transition("approved_for_test","withdraw");
      }
      await transition("suspended");
      privateReview={suspended:true,resumed:true,reviewWithdrawn:current.release.website===true};
    }
  } finally {
    // The outer transaction also aborts on any error, including rollback failure.
    await client.query("ROLLBACK TO SAVEPOINT private_term_preview");
  }
  const after=await read();
  ensure(after.invoices.length===before.invoices.length &&
    after.subscription.contractId===selection.contractId && after.subscription.periodEndsAt===before.subscription.periodEndsAt &&
    after.tenant.revision===before.tenant.revision && after.tenant.state===before.tenant.state &&
    after.release.reviewed===before.release.reviewed && after.tenant.isPubliclyActive===false &&
    after.domains.length===before.domains.length && after.release.releaseDomain===before.release.releaseDomain &&
    after.release.orderingRequested===before.release.orderingRequested);
  const result={terms,duplicateBlocked,rolledBack:true,customerCharged:false,privateReview};
  if(gst){
    ensure(after.tenant.commercialActivation===false && after.release.publicEnabled===false);
    result.gstRecords=await gst.verifyRollback();
  }
  if(selection.includeQaReceipt){
    ensure(receipt && after.tenant.commercialActivation===false && after.release.publicEnabled===false &&
      after.subscription.recordedStatus===before.subscription.recordedStatus);
    // No usable payment evidence or internal invoice identifier leaves the rollback.
    const pdf=await require("./founder-documents").render({...receipt,number:"VOID",reference:null,rehearsal:true});
    result.qaReceipt={pdf:pdf.toString("base64"),total:receipt.total,tax:receipt.tax};
  }
  return result;
}
module.exports={input,previewTerms};
