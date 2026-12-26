"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {randomUUID}=require("node:crypto");
Object.assign(process.env,{NODE_ENV:"test",SUPABASE_URL:"https://fixture.invalid",
  SUPABASE_SERVICE_ROLE_KEY:randomUUID(),JWT_SECRET:randomUUID()});
const {preparePublication,releaseCheck,releaseReadiness}=require("../saas/release-check");
const {createSaasStore}=require("../saas/store");
const {parseCommand}=require("../saas/protocol");
const {verifiedTestCycle}=require("../payments/gateway-evidence");

function fixture() {
  const tenantId=randomUUID(),domainId=randomUUID(),hostname="qa-release.servehotels.xyz",propertyId="17";
  const req={authSession:{session_id:randomUUID(),version:1}};
  const detail={
    tenant:{tenantId,managed:true,propertyId,propertySlug:"qa-release",revision:4,state:"approved_for_test",privateClient:true,isPubliclyActive:false},
    operations:{ownerVerified:true},readiness:{configurationReady:true,subscriptionEligible:true},
    release:{website:true,profileExists:true,reviewed:true,publicEnabled:false,activationAvailable:true,releaseDomain:domainId,ownershipFresh:true,
      orderingRequested:true,food:true,channelReady:true},
    domains:[{domainId,hostname,state:"claimed",tlsReady:false}],
    subscription:{status:"paid_active",periodEndsAt:new Date(Date.now()+86400000).toISOString()}
  };
  const command={operation:"lifecycle.transition",idempotencyKey:"test-release-01",stepupToken:randomUUID(),payload:{
    tenantId,state:"approved_for_test",revision:4,reason:"Owner approved scope",
    release:{action:"publish",propertyId,hostname,domainId,ordering:true,ownerApproved:true,commercialActivation:true}}};
  const observation={ownershipVerified:true,publicAddressesVerified:true,ingressVerified:true,tlsReady:true,
    frontendBuildVerified:true,evidenceDigest:"f".repeat(64)};
  const options={readMenu:async()=>({
    menuItems:[{item_id:"chai",category:"snacks",name:"Tea",price:30}],
    categoryResult:{categories:[{category_key:"snacks",name:"Snacks"}]}
  }),allowedOrigins:["https://"+hostname],resolve:async name=>{
    assert.equal(name,"_saas-verify."+hostname+".");return [["saas-verify-"+randomUUID()]];
  },manifestHash:async()=>"e".repeat(64),createProbe:({authorizeJob})=>({probe:async job=>{
    assert(authorizeJob(job));assert(!authorizeJob({...job,revision:7}));
    return {validUntil:job.expiresAt,...observation};
  }})};
  const run=async()=>preparePublication({execute:async()=>detail},req,parseCommand(command),options);
  return {run,detail,command,req,options,observation};
}
test("private checkout requires a visible guest menu at readiness and again on publish",async()=>{
  const {fetchTenantPublicMenuData}=require("../utils/tenant-public-menu");
  const f=fixture(),id=f.detail.tenant.tenantId;
  const category={category_key:"snacks",name:"Snacks",is_active:true,staff_enabled:true,website_enabled:false,is_published:false};
  const dish={item_id:"tea",category:"snacks",name:"Tea",price:30};
  f.options.readMenu=(scope,slug)=>fetchTenantPublicMenuData(scope,slug,{transactionRunner:async(ctx,fn,opts)=>{
    assert.deepEqual(ctx,{tenantId:id,propertyId:"17"});
    assert.equal(opts.readOnly,true);
    return fn({query:async(sql,args)=>{
      assert.deepEqual(args,[id,"17","qa-release"]);
      return {rows:[{payload:sql.includes("public.menu_items")?dish:category}]};
    }});
  }});
  const check=async()=> (await releaseReadiness(f.detail,id,[],true,f.options)).checks.websiteMenu;
  assert.equal(await check(),false);
  await assert.rejects(f.run,{code:"TASK8_WEBSITE_MENU_EMPTY"});
  Object.assign(category,{is_published:true,qr_enabled:true});
  assert.equal(await check(),false);
  category.website_enabled=true;
  assert.equal(await check(),true);
  assert(await f.run());
  category.is_active=false;
  await assert.rejects(f.run,{code:"TASK8_WEBSITE_MENU_EMPTY"});
  category.is_active=true;
  dish.category="other";
  assert.equal(await check(),false);
  f.options.readMenu=async()=>{throw Error("read failed")};
  await assert.rejects(f.run,/read failed/);
  f.command.payload.release.ordering=false;
  f.detail.release.orderingRequested=false;
  assert.equal(await check(),undefined);
  assert(await f.run());
});
test("only a matching stored platform claim selects wildcard verification at launch",async()=>{
  const {detail,req,command,options}=fixture();
  let txt=0,platform=0;
  const row={tenantId:detail.tenant.tenantId,propertyId:"17",revision:4,domainId:detail.release.releaseDomain,
    hostname:detail.domains[0].hostname,challengeDigest:"a".repeat(64)};
  const store={execute:async()=>detail,platformContext:async()=>row};
  options.createPlatformProbe=opts=>{platform++;return options.createProbe(opts);};
  const resolve=options.resolve;
  options.resolve=name=>{txt++;return resolve(name);};
  const run=()=>preparePublication(store,req,parseCommand(command),options);
  assert.equal((await run()).challengeDigest,row.challengeDigest);
  assert.equal(platform,1);assert.equal(txt,0);
  row.tenantId=randomUUID();
  await assert.rejects(run,{code:"TASK8_RELEASE_PENDING"});
  detail.tenant.legacyEnrolled=true;detail.release.legacyHostname=row.hostname;
  await run();assert.equal(txt,1);assert.equal(platform,1);
  detail.tenant.legacyEnrolled=false;store.platformContext=async()=>null;
  await run();assert.equal(txt,2);assert.equal(platform,1);
});
test("fast publication fits the SQL 60s ceiling despite clock skew and respects earlier TLS expiry",async()=>{
  const f=fixture();
  const started=Date.now();
  const proof=await f.run();
  // A fast check with the application clock ahead used to exceed the DB ceiling.
  const dbBehind=started-5000, dbAhead=Date.now()+5000;
  assert(Date.parse(proof.expiresAt)<=dbBehind+60000);
  assert(Date.parse(proof.expiresAt)>dbAhead);
  f.observation.validUntil=new Date(Date.now()+8000).toISOString();
  assert.equal((await f.run()).expiresAt,f.observation.validUntil);
});
test("publication binds the verified session, scope and fresh network proof inside the canonical transaction",async()=>{
  const {run,detail,command,req}=fixture();
  assert.equal(releaseCheck(detail,command.payload.tenantId).checks.approvedForPublicUse,false);
  const proof=await run();
  assert.equal(proof.sessionId,req.authSession.session_id);
  assert.equal(proof.domainId,command.payload.release.domainId);
  assert.equal(proof.revision,command.payload.revision);
  assert.throws(()=>parseCommand({...command,publicationProof:proof}));
  assert.throws(()=>parseCommand({...command,payload:{...command.payload,release:{...command.payload.release,tlsReady:true}}}));
  let tx=0,calls=[];
  const store=createSaasStore(async fn=>{tx++;return fn({query:async(sql,args)=>{
    calls.push([sql,args]);return {rows:[{result:{ok:true}}]};
  }});});
  await assert.rejects(store.execute(req,command));
  await store.execute(req,{...command,publicationProof:proof});
  assert.equal(tx,1);assert.equal(calls.length,2);
  assert.match(calls[0][0],/set_config.*true/);
  assert.deepEqual(JSON.parse(calls[0][1][0]),proof);
  assert.deepEqual(JSON.parse(calls[1][1][3]),command.payload);
  assert.equal(calls[1][1][5],command.stepupToken);
});
test("missing approval, scope changes, stale DNS, expired plans and failed probes block publication",async()=>{
  for(const mutate of [
    f=>f.detail.tenant.revision++,f=>f.detail.tenant.propertyId="19",f=>f.detail.tenant.tenantId=randomUUID(),
    f=>f.detail.tenant.isPubliclyActive=true,f=>f.detail.operations.ownerVerified=false,
    f=>f.detail.release.reviewed=false,f=>f.detail.domains[0].state="simulated",f=>f.detail.release.activationAvailable=false,
    f=>f.detail.tenant.privateClient=false,f=>f.detail.release.publicEnabled=true,f=>delete f.command.payload.release.commercialActivation,
    f=>f.detail.release.ownershipFresh=false,f=>f.detail.release.food=false,f=>f.detail.release.orderingRequested=false,
    f=>f.detail.release.channelReady=false,
    f=>f.command.payload.release.ownerApproved=false,f=>f.command.payload.release.hostname="other.example.org",
    f=>f.command.payload.release.domainId=randomUUID(),f=>f.options.allowedOrigins=[],
    f=>f.detail.subscription.status="trialing",f=>f.detail.subscription.periodEndsAt="2020-01-01",
    f=>f.options.resolve=async()=>[],f=>f.observation.validUntil="2020-01-01",f=>f.observation.validUntil="2099-01-01",
    ...Object.keys(fixture().observation).map(k=>f=>f.observation[k]=false)
  ]){const f=fixture();mutate(f);await assert.rejects(f.run(),undefined,String(mutate));}
  const view=fixture();view.command.payload.release.ordering=false;view.detail.release.orderingRequested=false;
  view.detail.release.food=false;assert(await view.run());
});
test("enrolled sites use their reviewed hostname and existing owner even without private setup",async()=>{
  const f=fixture(),host=f.detail.domains[0].hostname;
  f.detail.tenant.legacyEnrolled=true;
  f.options.readMenu=async()=>{throw Error("legacy activation must keep its existing channels")};
  f.detail.operations=null;
  Object.assign(f.detail.release,{ownerVerified:true,legacyHostname:host});
  assert.equal((await f.run()).hostname,host);
  f.detail.release.legacyHostname="other.servehotels.xyz";
  await assert.rejects(f.run(),{code:"TASK8_RELEASE_PENDING"});
  f.detail.release.legacyHostname=host;
  f.detail.release.ownerVerified=false;
  await assert.rejects(f.run(),{code:"TASK8_RELEASE_PENDING"});
  assert(require("../saas/site-origin").matchesRelease({primary_domain:host.toUpperCase(),is_active:true,sh_guest_release:"on"},host));
});
test("a verified property can use a new guest origin without trusting staff or platform origins", async()=>{
  const f=fixture();
  f.options.allowedOrigins=[];
  f.options.dynamicOrigins=true;
  const host=f.detail.domains[0].hostname;
  assert.equal((await f.run()).hostname,host);
  const {guestOriginHost,matchesRelease,guestOrdering}=require("../saas/site-origin");
  const req=(path,origin="https://"+host)=>guestOriginHost({path,method:"GET",headers:{origin}});
  assert.equal(req("/api/public/hotel/qa"),host);
  for(const path of ["/api/staff","/api/auth/refresh","/api/admin/saas","/api/payments/init","/api/public/login-branding","/api/orders-fake"])assert.equal(req(path),"");
  for(const origin of ["https://servehotels.xyz","https://www.servehotels.xyz","http://"+host,"https://"+host+":8443","https://"+host+"/path","https://127.0.0.1","null"])assert.equal(req("/api/tenant/resolve",origin),"");
  const row={sh_guest_release:"cash",primary_domain:host,is_active:true};
  assert.equal(matchesRelease(row,host),true);
  assert.equal(matchesRelease(row,"other.servehotels.xyz"),false);
  for(const status of ["legacy","off",null,undefined])assert.equal(matchesRelease({...row,sh_guest_release:status},host),false);
  assert.equal(matchesRelease({...row,is_active:false},host),false);
  const settings={customerOrderingEnabled:true,secureOnlinePaymentEnabled:true,cashOnDeliveryEnabled:true};
  assert.equal(guestOrdering(settings,"legacy"),settings);
  assert.equal(guestOrdering(settings,"on").customerOrderingEnabled,false);
  assert.equal(guestOrdering(settings,"cash").secureOnlinePaymentEnabled,false);
  assert.equal(guestOrdering(settings,"cash").customerOrderingEnabled,true);
  assert.equal(guestOrdering({...settings,customerOrderingEnabled:false},"cash").customerOrderingEnabled,false);
});
test("a TEST rehearsal never supplies evidence for LIVE or outstanding funds",()=>{
  const g={mode:"TEST",accountId:randomUUID(),merchantRef:"merchant",credentialRef:"cred",
    perHotelFeatureEnabled:true,configured:true,secretConfigured:true,webhookConfigured:true,
    resolutionMode:"PER_PROPERTY",status:"ACTIVE"};
  const proof={lastCapture:new Date(),lastRefund:new Date(),unresolved:0,openPayments:0,openRefunds:0};
  assert.equal(verifiedTestCycle(g,proof),true);
  for(const k of Object.keys(proof))assert.equal(verifiedTestCycle(g,{...proof,[k]:proof[k]?null:1}),false);
  for(const k of Object.keys(g))assert.equal(verifiedTestCycle({...g,[k]:null},proof),false);
  assert.equal(verifiedTestCycle({...g,mode:"LIVE"},proof),false);
});
