"use strict";
const {createHash}=require("node:crypto");
const {createDomainVerificationProbe,strictHostname}=require("./domain-verification-probe");
const {readSaasConfig}=require("./config");
const ingress="www.servehotels.xyz";

// A successful challenge is necessary but insufficient. Compare each verified
// peer to the release actually served by the platform, never to caller input.
async function manifestHash() {
  const response=await fetch("https://"+ingress+"/_release-manifest.json",{
    signal:AbortSignal.timeout(5000),redirect:"error",headers:{"Accept-Encoding":"identity"}
  });
  if(response.status!==200) throw Error("Manifest unavailable");
  const chunks=[];
  let size=0;
  for await(const chunk of response.body) {
    size+=chunk.length;
    if(size>32768) throw Error("Manifest size exceeded");
    chunks.push(chunk);
  }
  const bytes=Buffer.concat(chunks);
  const manifest=JSON.parse(bytes.toString("utf8"));
  if(manifest.schema!=="TASK7_FRONTEND_RELEASE_MANIFEST_V1"||!Array.isArray(manifest.files)||
      !manifest.files.length||!/^[a-f0-9]{64}$/.test(manifest.artifactSha256)) throw Error("Invalid release");
  return createHash("sha256").update(bytes).digest("hex");
}

// Only called AFTER the grant-checked database command matched the challenge.
// Evidence is deliberately transient and cannot update TLS flags or publish.
async function inspectDomain(store,req,command,result,options={}) {
  const {tenantId,domainId,evidenceDigest}=command.payload;
  const pending={ingress:false,tls:false,build:false};
  if(command.operation!=="domains.verify" || command.payload.simulation!==false ||
    result?.domainId!==domainId || result.ownershipVerified!==true || result.replayed ||
    !/^[a-f0-9]{64}$/.test(evidenceDigest)) return pending;
  const get=()=>store.execute(req,{operation:"tenants.get",payload:{tenantId}});
  const detail=await get();
  const domain=detail.domains?.find(d=>d.domainId===domainId && d.state!=="revoked");
  const tenant=detail.tenant;
  if(!domain||!strictHostname(domain.hostname)||tenant?.tenantId!==tenantId||!tenant.managed||
    !Number.isFinite(Date.parse(domain.ownershipCheckedAt))||
    Math.abs(Date.now()-Date.parse(domain.ownershipCheckedAt))>300000)return pending;
  const job={domainId,tenantId,propertyId:String(tenant.propertyId),revision:Number(tenant.revision),
    hostname:domain.hostname,challengeDigest:evidenceDigest,expiresAt:new Date(Date.now()+60000).toISOString()};
  const probe=(options.createProbe||createDomainVerificationProbe)({
    enabled:true,expectedIngress:ingress,expectedManifestSha256:await (options.manifestHash||manifestHash)(),
    authorizeJob:j=>Object.keys(job).every(k=>j[k]===job[k])
  });
  const observation=await probe.probe(job);
  const current=await get();
  if(current.tenant?.tenantId!==tenantId||current.tenant.revision!==tenant.revision||
     current.tenant.propertyId!==tenant.propertyId||!current.domains?.some(d=>d.domainId===domainId&&
       d.hostname===domain.hostname&&d.state!=="revoked"&&d.ownershipCheckedAt===domain.ownershipCheckedAt))return pending;
  return {ingress:observation.ingressVerified===true,tls:observation.tlsReady===true,
    build:observation.frontendBuildVerified===true,validUntil:observation.validUntil};
}

function releaseCheck(detail,tenantId) {
  const {tenant,release:r,operations,readiness:ready,subscription:sub,domains}=detail;
  if(tenant?.tenantId!==tenantId||tenant?.managed!==true||!r)
    throw Object.assign(new Error("Invalid property"),{code:"TASK8_PROPERTY_REQUIRED"});
  const d=domains?.find(d=>d.domainId===r.releaseDomain && d.state!=="revoked");
  const checks={
    approved:tenant.state==="approved_for_test",owner:operations?.ownerVerified===true,
    subscription:ready?.subscriptionEligible===true && ["paid_active","complimentary"].includes(sub?.status)
      && Date.parse(sub.periodEndsAt)>Date.now(),
    website:r.website===true && r.profileExists===true && ready?.configurationReady===true,
    review:r.reviewed===true,domain:!!d,ownership:!!d && r.ownershipFresh===true,
    tls:d?.tlsReady===true,ordering:r.orderingRequested===false || (r.orderingRequested===true && r.food===true),
    privateRestrictionCleared:tenant.privateClient===false,
    approvedForPublicUse:readSaasConfig().productionActivationEnabled===true && r.publicEnabled===true
  };
  return {checks,publiclyActive:tenant.isPubliclyActive===true,hostname:d?.hostname||null,
    orderingRequested:r.orderingRequested===true,changed:false};
}
module.exports={inspectDomain,releaseCheck,manifestHash};
