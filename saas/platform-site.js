"use strict";
const {randomUUID,createHash}=require("node:crypto");
const {z}=require("zod");
const {platformName,zone}=require("./platform-name");
const {createPlatformProbe}=require("./domain-verification-probe");

const input=z.object({
  tenantId:z.string().uuid(),
  propertyId:z.string().regex(/^[1-9][0-9]{0,18}$/).refine(v=>BigInt(v)<=9223372036854775807n),
  revision:z.number().int().positive().safe(),
  label:z.string().trim().toLowerCase().refine(v=>platformName(v+"."+zone)),
  preview:z.boolean(),password:z.string().min(8).max(256)
}).strict();
const digest=/^[a-f0-9]{64}$/;
const fail=(code="TASK8_PLATFORM_PENDING")=>{throw Object.assign(new Error(code),{code,status:409});};
const validate=(scope,row)=>{
  if(!row || !["tenantId","propertyId","revision","hostname"].every(k=>row[k]===scope[k]) ||
    !platformName(row.hostname) || (row.domainId===null ? row.challengeDigest!==null :
    !z.string().uuid().safeParse(row.domainId).success || !digest.test(row.challengeDigest))) fail("TASK8_PLATFORM_SCOPE");
  return row;
};

// Only the private store reads claim digests. Neither challenges nor session
// credentials are serialized in the result of this API.
async function context(client,session,scope,purpose) {
  const {tenantId,propertyId,revision,hostname}=scope;
  const row=(await client.query(
    "select saas_control.platform_site_context($1::uuid,$2::bigint,$3::uuid,$4::bigint,$5::bigint,$6::text,$7::text) as result",
    [session.session_id,session.version,tenantId,propertyId,revision,hostname,purpose])).rows[0].result;
  if(row===null && purpose==="publish")return null; // a custom claim uses its original TXT
  return validate(scope,row);
}

function complete(observation,job) {
  return ["hostname","domainId","tenantId","revision","propertyId"].every(k=>observation?.[k]===job[k]) &&
    ["ownershipVerified","publicAddressesVerified","ingressVerified","tlsReady","frontendBuildVerified"]
    .every(k=>observation?.[k]===true) && Date.parse(observation.validUntil)>Date.now() &&
    Date.parse(observation.validUntil)<=Date.parse(job.expiresAt) && digest.test(observation.evidenceDigest);
}

async function provision(store,req,selection,options={}) {
  const {tenantId,propertyId,revision,preview,label}=selection;
  const scope={tenantId,propertyId,revision,hostname:label+"."+zone};
  if(!platformName(scope.hostname))fail("TASK8_PLATFORM_SCOPE");
  const purpose=preview?"preview":"provision";
  const before=validate(scope,await store.platformContext(req,scope,purpose));
  // An unclaimed address gets a one-use, server-only probe identity. Never
  // hold a SQL lock or connection while contacting the edge.
  const job={...scope,domainId:before.domainId||randomUUID(),
    challengeDigest:before.challengeDigest||createHash("sha256").update(randomUUID()).digest("hex"),
    expiresAt:new Date(Date.now()+60000).toISOString()};
  const observation=await require("./release-check").observe(job,{...options,
    createProbe:options.createProbe||createPlatformProbe}).catch(()=>fail());
  if(!complete(observation,job))fail();
  const result=await store.commitPlatform(req,{scope,purpose,before,validUntil:observation.validUntil});
  return {hostname:scope.hostname,preview,domainId:preview?null:result.domainId,
    ownershipCheckedAt:preview?null:result.ownershipCheckedAt,dns:true,https:true,build:true,published:false};
}

async function commit(client,session,{scope,purpose,before,validUntil}) {
  const {tenantId,propertyId,hostname}=scope;
  const preview=purpose==="preview";
  if(!preview && purpose!=="provision")fail("TASK8_PLATFORM_SCOPE");
  // Re-lock and re-authorize the exact tenant and revision in the same
  // transaction that consumes step-up. A conflict aborts both writes.
  const current=await context(client,session,scope,purpose);
  if(!(Date.parse(validUntil)>Date.now()) || current.domainId!==before.domainId ||
    current.challengeDigest!==before.challengeDigest)fail("TASK8_DOMAIN_CONFLICT");
  const auth=[session.session_id,session.version];
  const execute=async(op,body,key=null,token=null)=>(await client.query(
    "select saas_control.execute($1::uuid,$2::bigint,$3::text,$4::jsonb,$5::text,$6::text) as result",
    [...auth,op,JSON.stringify(body),key,token])).rows[0].result;
  const snapshot=async()=> {
    const detail=await execute("tenants.get",{tenantId});
    if(detail.tenant?.tenantId!==tenantId || detail.tenant.propertyId!==propertyId ||
       detail.tenant.revision!==scope.revision || detail.tenant.commercialActivation===true ||
       detail.tenant.isPubliclyActive!==false) fail("TASK8_PLATFORM_SCOPE");
    return detail.domains;
  };
  const original=preview?await snapshot():null;
  if(preview)await client.query("savepoint platform_preview");
  let verified;
  try {
    let claim=current;
    if(!claim.domainId) {
      const saved=await execute("domains.claim",{tenantId,propertyId,hostname,kind:"platform"},randomUUID());
      claim=await context(client,session,scope,purpose);
      if(!claim.domainId || claim.domainId!==saved.domainId || saved.hostname!==hostname ||
        createHash("sha256").update(saved.dnsChallenge).digest("hex")!==claim.challengeDigest)fail();
    }
    const check={tenantId,domainId:claim.domainId,simulation:false,evidenceDigest:claim.challengeDigest};
    const step=(await client.query("select saas_control.issue_stepup($1::uuid,$2::bigint,$3::text,$4::jsonb) as result",
      [...auth,"domains.verify",JSON.stringify(check)])).rows[0].result;
    const result=await execute("domains.verify",check,randomUUID(),step.token);
    if(!result?.ownershipVerified||result.domainId!==claim.domainId||result.publicRoutingChanged!==false)fail();
    verified=(await snapshot()).find(d=>d.domainId===claim.domainId&&d.hostname===hostname&&d.state==="claimed");
    if(!Number.isFinite(Date.parse(verified?.ownershipCheckedAt)) || !(Date.parse(validUntil)>Date.now()))fail();
  } finally {
    if(preview)await client.query("rollback to savepoint platform_preview");
  }
  if(preview){
    const restored=await snapshot();
    if(restored.length!==original.length || original.some(d=>!restored.some(x=>x.domainId===d.domainId &&
      x.state===d.state && x.hostname===d.hostname && x.ownershipCheckedAt===d.ownershipCheckedAt)))fail();
  }
  return verified;
}

module.exports={input,context,provision,commit};
