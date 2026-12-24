"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {randomUUID,createHash}=require("node:crypto");
const {EventEmitter}=require("node:events");
const {input,provision,commit}=require("../saas/platform-site");
const {createPlatformProbe,createDomainVerificationProbe}=require("../saas/domain-verification-probe");
const sha=x=>createHash("sha256").update(x).digest("hex");
const scope={tenantId:randomUUID(),revision:8,propertyId:"35",hostname:"orchard.servehotels.xyz"};
const selection={tenantId:scope.tenantId,revision:8,propertyId:"35",label:"orchard",preview:true};
const req={authSession:{session_id:randomUUID(),version:2}};
const fresh=()=>new Date(Date.now()+60000).toISOString();

test("a single platform label is the only input, never a hostname, proof, IP or release",()=>{
  const ok={...selection,password:"fake-password"};
  assert(input.safeParse(ok).success);
  for(const label of ["api","owner","admin","www","staging","saas","login","www.example.com","x/y","x%2e","-test","a-","123","xn--fake","a".repeat(64)])
    assert(!input.safeParse({...ok,label}).success,label);
  for(const extra of ["challengeDigest","kind","domainId","publish","commercialActivation","url","hostname"])
    assert(!input.safeParse({...ok,[extra]:true}).success,extra);
  assert(!input.safeParse({...ok,preview:"false"}).success);
});

async function network(change={}) {
  const address="104.21.25.233", v6="2606:4700:3031::6815:19e9";
  const job=change.job||{...scope,hostname:change.host||scope.hostname,domainId:randomUUID(),challengeDigest:sha("proof"),expiresAt:fresh()};
  const contacts=[];
  const probe=(change.custom?createDomainVerificationProbe:createPlatformProbe)({
    enabled:true,expectedIngress:"www.servehotels.xyz",expectedManifestSha256:sha(change.body||"manifest"),authorizeJob:()=>true,
    resolverFactory:()=>({resolveTxt:async()=>[],resolveNs:async()=>change.ns||[],resolveCname:async()=>change.alias||[],
      resolve4:async name=>[{address:name===scope.hostname&&change.ip||address,ttl:10}],
      resolve6:async()=>[{address:v6,ttl:10}],cancel(){}}),
    request:(opts,done)=>{
      assert(opts.rejectUnauthorized&&opts.agent===false);
      assert.equal(opts.servername,job.hostname);
      contacts.push(opts.hostname);
      const socket=Object.assign(new EventEmitter(),{authorized:true,remoteAddress:opts.hostname,remotePort:443,
        getProtocol:()=>"TLSv1.3",destroy(){},getPeerCertificate:()=>({
          subjectaltname:change.san||"DNS:servehotels.xyz, DNS:*.servehotels.xyz",
          valid_from:"2025-01-01",valid_to:"2040-01-01"})});
      const r=new EventEmitter();
      r.destroy=()=>{};
      r.end=()=>{
        r.emit("socket",socket);socket.emit("secureConnect");
        const res=Object.assign(new EventEmitter(),{socket,statusCode:200,headers:change.headers||{},complete:true,destroy(){}});
        const data=change.badIPv6&&opts.hostname===v6?"stale":change.body||"manifest";
        done(res);res.emit("data",data.slice(0,32768));res.emit("data",data.slice(32768));res.emit("end");
      };
      return r;
    }});
  return {obs:await probe.probe(job),contacts};
}
test("platform requires both ingress families, wildcard and apex SAN, and identical manifests",async()=>{
  const {obs,contacts}=await network();
  assert.equal(obs.reasonCode,"TASK8_DOMAIN_PROBE_OBSERVED");
  assert(obs.tlsReady&&obs.ownershipVerified&&obs.frontendBuildVerified&&!obs.publicActivationApproved);
  assert.equal(contacts.length,2);
  for(const c of [{host:"outside.servehotels.xyz.net"},{host:"foo.bar.servehotels.xyz"},{host:"admin.servehotels.xyz"},
    {ip:"127.0.0.1"},{ip:"1.1.1.1"},{alias:["www.servehotels.xyz"]},{ns:["other.example.org"]},
    {san:"DNS:orchard.servehotels.xyz"},{san:"DNS:*.servehotels.xyz"},{badIPv6:true},{custom:true}])
    assert(!(await network(c)).obs.ownershipVerified,JSON.stringify(c));
});
test("a full website inventory fits both manifest checks and retains strict size and digest checks",async t=>{
  const {manifestHash}=require("../saas/release-check");
  const {MANIFEST_BYTE_LIMIT:limit}=require("../saas/domain-verification-probe");
  assert.equal(limit,131072);
  const json=JSON.stringify({schema:"TASK7_FRONTEND_RELEASE_MANIFEST_V1",artifactSha256:sha("release"),
    files:Array.from({length:150},(_,i)=>({path:"js/"+i+".js",sha256:sha(String(i))}))});
  let body;
  t.mock.method(global,"fetch",async()=>new Response(body));
  for(const size of [45739,limit]){
    body=json.padEnd(size);
    assert.equal(await manifestHash(),sha(body));
    assert((await network({body,headers:{"content-length":String(size)}})).obs.frontendBuildVerified);
    assert(!(await network({body,badIPv6:true})).obs.frontendBuildVerified);
  }
  body=json.padEnd(limit+1);
  await assert.rejects(manifestHash(),/size exceeded/);
  for(const cfg of [{body},{headers:{"content-length":String(limit+1)}}]){
    const {obs}=await network(cfg);
    assert.equal(obs.frontendBuildVerified,false);
    assert.match(obs.reasonCode,/BODY_LIMIT/);
  }
});
function fixture() {
  let record,prior,probes=0;
  const execute=[];
  const state=()=>({...scope,domainId:record?.domainId||null,challengeDigest:record?.challengeDigest||null});
  const client={query:async(sql,params=[])=>{
    const [, ,op,raw]=params;
    const wrap=result=>({rows:[{result}]});
    if(sql.includes("platform_site_context"))return wrap(state());
    if(sql.includes("issue_stepup"))return wrap({token:"internal-proof"});
    if(sql.startsWith("savepoint")){prior=record;return;}
    if(sql.startsWith("rollback")){record=prior;return;}
    const body=JSON.parse(raw);
    execute.push(op);
    assert.equal(body.tenantId,scope.tenantId);
    if(op==="tenants.get")return wrap({tenant:{...scope,isPubliclyActive:false,commercialActivation:false},domains:record?[record]:[]});
    if(op==="domains.claim"){
      const dnsChallenge="saas-verify-"+randomUUID();
      record={...scope,domainId:randomUUID(),challengeDigest:sha(dnsChallenge),state:"claimed"};
      return wrap({...record,dnsChallenge});
    }
    assert.equal(op,"domains.verify");assert.equal(params[5],"internal-proof");
    assert.equal(body.evidenceDigest,record.challengeDigest);assert.equal(body.simulation,false);
    record={...record,ownershipCheckedAt:new Date().toISOString()};
    return wrap({domainId:record.domainId,ownershipVerified:true,publicRoutingChanged:false});
  }};
  const store={platformContext:async()=>state(),commitPlatform:async(r,args)=>commit(client,r.authSession,args)};
  const options={manifestHash:async()=>sha("manifest"),createProbe:({authorizeJob})=>({probe:async job=>{
    probes++;assert(authorizeJob(job));assert(!authorizeJob({...job,hostname:"www.servehotels.xyz"}));
    return (await network({job})).obs;
  }})};
  return {store,options,execute,state,client,probes:()=>probes};
}
test("preview rolls back the real command sequence, save and recheck reuse one claim",async()=>{
  const f=fixture();
  const run=preview=>provision(f.store,req,{...selection,preview},f.options);
  const preview=await run(true);
  assert(!preview.domainId&&!f.state().domainId);
  const saved=await run(false),again=await run(false);
  assert.equal(saved.domainId,again.domainId);
  assert.equal(f.execute.filter(op=>op==="domains.claim").length,2);
  assert.equal(f.probes(),3);
  assert.equal(saved.published,false);
  assert(!JSON.stringify(saved).includes("Digest"));
  assert(!f.execute.includes("lifecycle.transition"));
});
test("reject stale scope, tenant substitution, expired proof and incomplete DNS before writing",async()=>{
  const f=fixture();
  await assert.rejects(provision({...f.store,platformContext:async()=>({...f.state(),tenantId:randomUUID()})},req,selection,f.options));
  assert.equal(f.probes(),0);
  await assert.rejects(provision(f.store,req,selection,{...f.options,createProbe:()=>({probe:async()=>({tlsReady:false})})}));
  for(const before of [{...f.state(),domainId:randomUUID()},f.state()]){
    await assert.rejects(commit(f.client,req.authSession,{scope,purpose:"provision",before,validUntil:"2001-01-01"}));
  }
  assert.deepEqual(f.execute,[]);
});
