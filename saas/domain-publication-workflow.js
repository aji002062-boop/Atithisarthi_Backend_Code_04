"use strict";

// This workflow never resolves DNS, provisions a domain, approves an operator
// receipt or chooses a hostname. SQL derives and locks every canonical binding.
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OPERATIONS=new Set(["preview.publish","test.activate","deactivate"]),DIGEST=/^[a-f0-9]{64}$/;
const object=value=>value!==null&&typeof value==="object"&&!Array.isArray(value);
const fail=code=>{throw Object.assign(new Error(code),{code});};
const check=(value,code="TASK8_DOMAIN_PUBLICATION_INPUT_INVALID")=>{if(!value)fail(code);};
const exact=(value,keys)=>check(object(value)&&Object.keys(value).sort().join(",")===keys.sort().join(","));
const timestamp=value=>typeof value==="string"&&/^\d{4}-\d{2}-\d{2}T/.test(value)&&Number.isFinite(Date.parse(value));
function session(req){check(req?.authPrincipal?.principal_type==="platform_admin"&&UUID.test(req?.authSession?.session_id)
  &&/^[1-9][0-9]{0,18}$/.test(String(req?.authSession?.version)),"TASK8_DOMAIN_PUBLICATION_SESSION_REQUIRED");}
function payload(value){exact(value,["tenantId","domainId","expectedEffectVersion","reason"]);check(UUID.test(value.tenantId)&&UUID.test(value.domainId)
  &&Number.isSafeInteger(value.expectedEffectVersion)&&value.expectedEffectVersion>=0&&typeof value.reason==="string"&&value.reason.trim().length>=8&&value.reason.length<=500);}
function receipt(value){
  check(object(value)&&UUID.test(value.requestId)&&UUID.test(value.tenantId)&&UUID.test(value.domainId)&&OPERATIONS.has(value.operation)
    &&["prepared","applied","expired"].includes(value.state)&&/^[1-9][0-9]{0,18}$/.test(value.propertyId)
    &&typeof value.propertySlug==="string"&&/^[a-z0-9][a-z0-9-]{0,119}$/.test(value.propertySlug)
    &&typeof value.hostname==="string"&&value.hostname.length<=253&&/^[a-z0-9.-]+$/.test(value.hostname)
    &&Number.isSafeInteger(value.effectVersion)&&value.effectVersion>=0&&Number.isSafeInteger(value.domainRevision)&&value.domainRevision>=0
    &&DIGEST.test(value.sourceDigest)&&timestamp(value.expiresAt)&&typeof value.effectCurrent==="boolean"&&typeof value.canonicalActive==="boolean"
    &&typeof value.testPublicationApproved==="boolean"&&typeof value.duplicate==="boolean"&&value.mode==="test"&&value.productionActivationApproved===false
    &&(!value.testPublicationApproved||value.operation==="test.activate"&&value.state==="applied"&&value.effectCurrent&&value.canonicalActive),"TASK8_DOMAIN_PUBLICATION_STORE_RESULT_INVALID");
  const keys=["requestId","tenantId","domainId","operation","state","propertyId","propertySlug","hostname","effectVersion","domainRevision","sourceDigest","expiresAt","effectCurrent","canonicalActive","testPublicationApproved","duplicate"];
  return Object.freeze({...Object.fromEntries(keys.map(key=>[key,value[key]])),mode:"test",productionActivationApproved:false});
}
function createDomainPublicationWorkflow({enabled=false,store,reauthenticate,invalidate=async()=>{}}={}){
  if(enabled===true)check(store&&["issueStepup","prepare","apply","read"].every(name=>typeof store[name]==="function")&&typeof reauthenticate==="function"&&typeof invalidate==="function","TASK8_DOMAIN_PUBLICATION_CONFIGURATION_INVALID");
  const ready=req=>{check(enabled===true,"TASK8_DOMAIN_PUBLICATION_DISABLED");session(req);};
  const scoped=input=>{exact(input,["tenantId","requestId"]);check(UUID.test(input.tenantId)&&UUID.test(input.requestId));};
  return Object.freeze({
    async issueStepup(req,input){ready(req);exact(input,["operation","payload","password"]);check(OPERATIONS.has(input.operation));payload(input.payload);check(typeof input.password==="string"&&input.password.length>=8&&input.password.length<=256);
      check(await reauthenticate(req,input.password)===true,"TASK8_DOMAIN_PUBLICATION_REAUTHENTICATION_FAILED");const value=await store.issueStepup(req,input.operation,input.payload);
      check(object(value)&&DIGEST.test(value.token)&&timestamp(value.expiresAt),"TASK8_DOMAIN_PUBLICATION_STORE_RESULT_INVALID");return Object.freeze({token:value.token,expiresAt:value.expiresAt});},
    async prepare(req,input){ready(req);exact(input,["operation","payload","idempotencyKey","stepupToken"]);check(OPERATIONS.has(input.operation));payload(input.payload);
      check(typeof input.idempotencyKey==="string"&&/^[A-Za-z0-9._:-]{8,120}$/.test(input.idempotencyKey)&&typeof input.stepupToken==="string"&&DIGEST.test(input.stepupToken));return receipt(await store.prepare(req,input));},
    async apply(req,input){ready(req);scoped(input);const value=receipt(await store.apply(req,input));check(value.requestId===input.requestId&&value.tenantId===input.tenantId,"TASK8_DOMAIN_PUBLICATION_STORE_RESULT_INVALID");
      // A failed cache effect cannot undo committed SQL. Report uncertainty and
      // inspect the durable request; never automatically repeat this mutation.
      if(value.state==="applied")try{await invalidate(Object.freeze({tenantId:value.tenantId,propertyId:value.propertyId,propertySlug:value.propertySlug,effectVersion:value.effectVersion}));}catch{fail("TASK8_DOMAIN_PUBLICATION_CACHE_EFFECT_UNCONFIRMED");}return value;},
    async read(req,input){ready(req);scoped(input);const value=receipt(await store.read(req,input));check(value.requestId===input.requestId&&value.tenantId===input.tenantId,"TASK8_DOMAIN_PUBLICATION_STORE_RESULT_INVALID");return value;}
  });
}
module.exports={createDomainPublicationWorkflow};
