"use strict";
const {randomUUID}=require("node:crypto");
const {z}=require("zod");

// A preview can only exercise the same grant-checked procedure as a real
// private term. No supplied receipt, idempotency key or proof is accepted.
const input=z.object({
  tenantId:z.string().uuid(),contractId:z.string().uuid(),planVersionId:z.string().uuid(),
  amountMinor:z.number().int().positive().max(2000000000000),
  password:z.string().min(8).max(256)
}).strict();
function ensure(ok) {
  if (!ok) throw Object.assign(new Error("Invalid subscription preview"),{code:"TASK8_CONTRACT_CONFLICT"});
}
async function previewTerms(client,session,selection,guard=false) {
  const {tenantId,planVersionId,amountMinor}=selection;
  const auth=[session.session_id,session.version];
  const op="subscriptions.change";
  const execute="select saas_control.execute($1::uuid,$2::bigint,$3::text,$4::jsonb,$5::text,$6::text) as result";
  const read=async()=> (await client.query(execute,[...auth,"tenants.get",JSON.stringify({tenantId}),null,null])).rows[0].result;
  const before=await read();
  ensure(before.tenant?.tenantId===tenantId && before.tenant.privateClient===true &&
    before.tenant.isPubliclyActive===false && before.subscription?.contractId===selection.contractId);
  await client.query("SAVEPOINT private_term_preview");
  const terms=[];
  let duplicateBlocked=false;
  try {
    if (guard) await client.query("select saas_provider_review_test.assert_contract_change($1::uuid,$2::bigint,$3::text,$4::uuid)",[...auth,op,tenantId]);
    let contractId=selection.contractId;
    const apply=async reference=>{
      const payload=JSON.stringify({tenantId,planVersionId,contractId,amountMinor,reference,
        method:"bank",reason:"Private subscription preview only. No funds received.",confirmed:true,mode:"offline"});
      const proof=(await client.query("select saas_control.issue_stepup($1::uuid,$2::bigint,$3::text,$4::jsonb) as result",
        [...auth,op,payload])).rows[0].result.token;
      const data=(await client.query(execute,[...auth,op,payload,randomUUID(),proof])).rows[0].result;
      ensure(data?.tenantId===tenantId && data.customerCharged===false && data.contractId &&
        data.invoiceId && data.number && Number(data.totalMinor)===amountMinor &&
        Date.parse(data.periodEndsAt)>Date.parse(data.periodStart));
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
  } finally {
    // The outer transaction also aborts on any error, including rollback failure.
    await client.query("ROLLBACK TO SAVEPOINT private_term_preview");
  }
  const after=await read();
  ensure(after.invoices.length===before.invoices.length &&
    after.subscription.contractId===selection.contractId && after.subscription.periodEndsAt===before.subscription.periodEndsAt &&
    after.tenant.revision===before.tenant.revision && after.tenant.state===before.tenant.state);
  return {terms,duplicateBlocked,rolledBack:true,customerCharged:false};
}
module.exports={input,previewTerms};
