"use strict";
const {Resolver}=require("node:dns").promises;
const {createHash}=require("node:crypto");
const {strictHostname}=require("./domain-verification-probe");

// Resolve only the server's claimed name. The browser can neither provide
// ownership evidence nor turn a successful TXT check into TLS or routing.
async function bindDomainProof(store,req,command,resolve=async host=>{
  const resolver=new Resolver({timeout:1800,tries:2});
  return resolver.resolveTxt(host);
}){
  const {operation,payload}=command;
  if(operation!=="domains.verify"||payload.simulation!==false)return;
  const deny=()=>{throw Object.assign(new Error("Domain proof missing"),{status:409,code:"TASK8_DNS_MISSING"});};
  const detail=await store.execute(req,{operation:"tenants.get",payload:{tenantId:payload.tenantId}});
  const claim=detail?.domains?.find(row=>row.domainId===payload.domainId&&row.state!=="revoked");
  if(!claim||!strictHostname(claim.hostname)||claim.hostname.length>240)deny();
  const records=await resolve("_saas-verify."+claim.hostname+".").catch(deny);
  if(!Array.isArray(records)||records.length>32)deny();
  const tokens=records.map(parts=>parts.join("")).filter(value=>/^saas-verify-[a-f0-9-]{36}$/.test(value));
  if(tokens.length!==1)deny();
  command.payload={...payload,evidenceDigest:createHash("sha256").update(tokens[0]).digest("hex")};
}
module.exports={bindDomainProof};
