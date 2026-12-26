"use strict";
const {createHash}=require("node:crypto");
const {createDomainVerificationProbe,strictHostname,MANIFEST_BYTE_LIMIT}=require("./domain-verification-probe");
const {isGuestHostname}=require("./site-origin");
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
    if(size>MANIFEST_BYTE_LIMIT) throw Error("Manifest size exceeded");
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
  const observation=await observe(job,options);
  const current=await get();
  if(current.tenant?.tenantId!==tenantId||current.tenant.revision!==tenant.revision||
     current.tenant.propertyId!==tenant.propertyId||!current.domains?.some(d=>d.domainId===domainId&&
       d.hostname===domain.hostname&&d.state!=="revoked"&&d.ownershipCheckedAt===domain.ownershipCheckedAt))return pending;
  return {ingress:observation.ingressVerified===true,tls:observation.tlsReady===true,
    build:observation.frontendBuildVerified===true,validUntil:observation.validUntil};
}

async function observe(job,options) {
  const probe=(options.createProbe||createDomainVerificationProbe)({
    enabled:true,expectedIngress:ingress,expectedManifestSha256:await (options.manifestHash||manifestHash)(),
    authorizeJob:j=>Object.keys(job).every(k=>j[k]===job[k])
  });
  return probe.probe(job);
}

// A staff-only category can satisfy onboarding while the guest menu is empty.
// Use the same scoped projection as the guest route, without publishing any data.
async function checkWebsiteMenu(detail,report,options={}) {
  const {tenant}=detail;
  if(!report.orderingRequested || tenant.legacyEnrolled===true)return report;
  const scope={tenantId:tenant.tenantId,propertyId:String(tenant.propertyId),propertySlug:tenant.propertySlug};
  const read=options.readMenu || require("../utils/tenant-public-menu").fetchTenantPublicMenuData;
  const {buildPublicMenuPayload}=require("../utils/public-menu-presentation");
  report.checks.websiteMenu=!!(report.checks.website && report.checks.ordering && scope.propertySlug &&
    buildPublicMenuPayload(await read(scope,scope.propertySlug)).categories.length);
  return report;
}

async function releaseReadiness(detail,tenantId,allowedOrigins,dynamicOrigins,options) {
  return checkWebsiteMenu(detail,releaseCheck(detail,tenantId,allowedOrigins,dynamicOrigins),options);
}

// Only the server can supply this short-lived observation. Re-check the claim,
// revision and paid term in the same transaction as the final change.
async function preparePublication(store,req,command,options={}) {
  const {tenantId,revision,release}=command.payload;
  const reject=()=>{throw Object.assign(new Error("Release checks failed"),{code:"TASK8_RELEASE_PENDING",status:409});};
  const detail=await store.execute(req,{operation:"tenants.get",payload:{tenantId}});
  const report=releaseCheck(detail,tenantId,options.allowedOrigins,options.dynamicOrigins);
  const {checks,hostname,orderingRequested,publiclyActive}=report;
  if(!["approved","owner","subscription","website","review","domain","ownership","ordering"].every(k=>checks[k]) ||
    !checks.origin || !checks.channel || !checks.privateRestrictionCleared || release.commercialActivation!==true || detail.release.publicEnabled!==false || publiclyActive || detail.tenant.revision!==revision ||
    detail.release.releaseDomain!==release.domainId || String(detail.tenant.propertyId)!==release.propertyId ||
    (detail.tenant.legacyEnrolled===true && detail.release.legacyHostname!==hostname) ||
    hostname!==release.hostname || orderingRequested!==release.ordering || !strictHostname(hostname) ||
    /^(?:(?:www|admin|api|app|saas)\.)?servehotels\.xyz$/.test(hostname))reject();
  await checkWebsiteMenu(detail,report,options);
  if(checks.websiteMenu===false)throw Object.assign(new Error("No guest menu"),{code:"TASK8_WEBSITE_MENU_EMPTY",status:409});
  const lookup={operation:"domains.verify",payload:{tenantId,domainId:release.domainId,simulation:false}};
  // The database confirms the claim kind, property, revision and release
  // selection. A client cannot choose the proof method in a release request.
  let platform=null;
  if(detail.tenant.legacyEnrolled!==true && require("./platform-name").platformName(hostname) && store.platformContext) {
    platform=await store.platformContext(req,{tenantId,propertyId:release.propertyId,revision,hostname},"publish");
    if(platform && (platform.domainId!==release.domainId || platform.hostname!==hostname ||
       platform.tenantId!==tenantId || platform.propertyId!==release.propertyId || platform.revision!==revision ||
       !/^[a-f0-9]{64}$/.test(platform.challengeDigest)))reject();
  }
  if(!platform) await require("./domain-proof").bindDomainProof({execute:async()=>detail},req,lookup,options.resolve);
  // SQL rejects proofs more than 60 seconds ahead of its own clock. Leave
  // margin for clock skew even on fast probes (5s manifest + 12s probe budget).
  const job={tenantId,revision,hostname,domainId:release.domainId,propertyId:release.propertyId,
    challengeDigest:platform?.challengeDigest||lookup.payload.evidenceDigest,expiresAt:new Date(Date.now()+30000).toISOString()};
  const obs=await observe(job,platform ? {...options,createProbe:options.createPlatformProbe ||
    require("./domain-verification-probe").createPlatformProbe} : options).catch(reject);
  if(!["ownershipVerified","publicAddressesVerified","ingressVerified","tlsReady","frontendBuildVerified"]
    .every(k=>obs?.[k]===true) || !(Date.parse(obs.validUntil)>Date.now()) ||
    Date.parse(obs.validUntil)>Date.parse(job.expiresAt) || !/^[a-f0-9]{64}$/.test(obs.evidenceDigest))reject();
  return {...job,expiresAt:obs.validUntil,evidenceDigest:obs.evidenceDigest,sessionId:req.authSession.session_id};
}

function releaseCheck(detail,tenantId,allowedOrigins=[],dynamicOrigins=false) {
  const {tenant,release:r,operations,readiness:ready,subscription:sub,domains}=detail;
  if(tenant?.tenantId!==tenantId||tenant?.managed!==true||!r)
    throw Object.assign(new Error("Invalid property"),{code:"TASK8_PROPERTY_REQUIRED"});
  const d=domains?.find(d=>d.domainId===r.releaseDomain && d.state==="claimed");
  const checks={
    approved:tenant.state==="approved_for_test",owner:(operations?.ownerVerified??r.ownerVerified)===true,
    subscription:ready?.subscriptionEligible===true && ["paid_active","complimentary"].includes(sub?.status)
      && Date.parse(sub.periodEndsAt)>Date.now(),
    website:r.website===true && r.profileExists===true && ready?.configurationReady===true,
    review:r.reviewed===true,domain:!!d,ownership:!!d && r.ownershipFresh===true,
    origin:!!d && isGuestHostname(d.hostname) && (dynamicOrigins===true || allowedOrigins.includes("https://"+d.hostname)),channel:r.channelReady===true,
    tls:d?.tlsReady===true,ordering:r.orderingRequested===false || (r.orderingRequested===true && r.food===true),
    privateRestrictionCleared:tenant.privateClient===true && r.activationAvailable===true,
    approvedForPublicUse:r.publicEnabled===true && tenant.isPubliclyActive===true
  };
  return {checks,publiclyActive:tenant.isPubliclyActive===true,hostname:d?.hostname||null,
    orderingRequested:r.orderingRequested===true,changed:false};
}
module.exports={inspectDomain,releaseCheck,releaseReadiness,manifestHash,preparePublication,observe};
