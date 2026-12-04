"use strict";

// No environment, credential, pool, session implementation or timer is loaded on
// import. The real server calls this before its global body parsers.
const { AsyncLocalStorage } = require("node:async_hooks");
const PATHS = Object.freeze({ domains:"/api/admin/saas/domain-observations", provider:"/api/admin/saas/provider-test", webhook:"/api/saas/provider-test", recovery:"/api/admin/saas/provider-recovery",
  bootstrap:"/api/admin/saas/provider-bootstrap",review:"/api/admin/saas/provider-review",publication:"/api/admin/saas/domain-publication" });
const fault = code => Object.assign(new Error(code), {code});
const check = (value, code="TASK8_HOSTED_CONFIGURATION_INVALID") => { if(!value)throw fault(code); };
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
function number(value, fallback, min, max) {
  if(value===undefined||value==="")return fallback;
  check(typeof value==="string"&&/^[1-9][0-9]{0,5}$/.test(value));
  const parsed=Number(value);check(Number.isSafeInteger(parsed)&&parsed>=min&&parsed<=max);return parsed;
}
function readHostedTask8TestConfig(source={}) {
  try {
    check(object(source));
    const domains=source.TASK8_DOMAIN_HTTP_ENABLED==="true",provider=source.TASK8_PROVIDER_HTTP_ENABLED==="true",bootstrap=source.TASK8_PROVIDER_BOOTSTRAP_HTTP_ENABLED==="true",publication=source.TASK8_DOMAIN_PUBLICATION_HTTP_ENABLED==="true";
    if(!domains&&!provider&&!bootstrap&&!publication)return Object.freeze({domains:false,provider:false,bootstrap:false,review:false,publication:false,bootstrapDispatch:false,projection:false,dispatch:false,providerDispatch:false,recovery:false,origins:Object.freeze([])});
    const dispatch=source.TASK8_DOMAIN_DISPATCH_ENABLED==="true",providerDispatch=source.TASK8_PROVIDER_DISPATCH_ENABLED==="true",recovery=source.TASK8_PROVIDER_RECOVERY_HTTP_ENABLED==="true";
    const review=source.TASK8_PROVIDER_REVIEW_HTTP_ENABLED==="true",bootstrapDispatch=source.TASK8_PROVIDER_BOOTSTRAP_DISPATCH_ENABLED==="true";
    check((!dispatch||domains)&&(!providerDispatch||provider)&&(!recovery||provider)&&(!review||provider)&&(!bootstrapDispatch||bootstrap)&&(!publication||domains&&source.TASK8_DOMAIN_PUBLICATION_READS_ENABLED==="true"));
    check(source.TASK8_HOSTED_TEST_ENVIRONMENT==="isolated_staging"&&source.TASK8_CONTROL_PLANE_ENABLED==="true");
    const encoded=source.TASK8_HOSTED_TEST_ALLOWED_ORIGINS;check(typeof encoded==="string"&&encoded.length<=2048);
    const origins=JSON.parse(encoded);check(Array.isArray(origins)&&origins.length>0&&origins.length<=5);
    for(const origin of origins){check(typeof origin==="string"&&origin.length<=255);const url=new URL(origin);check(url.protocol==="https:"&&!url.username&&!url.password&&url.origin===origin);}
    check(new Set(origins).size===origins.length);
    return Object.freeze({domains,provider,bootstrap,review,publication,bootstrapDispatch,projection:provider&&source.TASK8_PROVIDER_PROJECTION_HTTP_ENABLED==="true",dispatch,providerDispatch,recovery,origins:Object.freeze([...origins]),
      adminLimit:number(source.TASK8_HOSTED_TEST_ADMIN_LIMIT,60,1,600),webhookLimit:number(source.TASK8_HOSTED_TEST_WEBHOOK_LIMIT,120,1,1200),
      deadlineMs:number(source.TASK8_HOSTED_TEST_REQUEST_TIMEOUT_MS,20000,1000,30000),
      inFlightLimit:number(source.TASK8_HOSTED_TEST_IN_FLIGHT_LIMIT,16,1,128),
      ...(dispatch?{dispatchBatchSize:number(source.TASK8_DOMAIN_DISPATCH_BATCH_SIZE,5,1,10),
        dispatchBudgetMs:number(source.TASK8_DOMAIN_DISPATCH_BUDGET_MS,30000,1,60000),
        dispatchIntervalMs:number(source.TASK8_DOMAIN_DISPATCH_INTERVAL_MS,5000,100,60000)}:{}),
      ...(providerDispatch?{providerDispatchBatchSize:number(source.TASK8_PROVIDER_DISPATCH_BATCH_SIZE,5,1,10),
        providerDispatchBudgetMs:number(source.TASK8_PROVIDER_DISPATCH_BUDGET_MS,30000,1,60000),
        providerDispatchIntervalMs:number(source.TASK8_PROVIDER_DISPATCH_INTERVAL_MS,5000,100,60000)}:{})});
  }catch{throw fault("TASK8_HOSTED_CONFIGURATION_INVALID");}
}
function defaultDependencies(config,source) {
  const result={sessions:require("../utils/auth-session"),compare:require("bcryptjs").compare,
    transaction:require("../utils/tenant-database").withAuthTransaction};
  if(config.provider||config.bootstrap){
    if(config.provider)check(source.TASK8_SAAS_TEST_ACCOUNT_BINDING_VERIFIED==="true");
    const accountId=source.TASK8_SAAS_TEST_ACCOUNT_ID,credentialVersion=source.TASK8_SAAS_TEST_CREDENTIAL_VERSION,handle=config.provider?source.TASK8_SAAS_TEST_BINDING_HANDLE:null;
    check(typeof accountId==="string"&&/^acc_[A-Za-z0-9]{1,80}$/.test(accountId));
    check(typeof credentialVersion==="string"&&/^[A-Za-z0-9._-]{1,60}$/.test(credentialVersion));
    if(config.provider)check(typeof handle==="string"&&/^test-[A-Za-z0-9_-]{8,80}$/.test(handle));
    const client=require("./razorpay-test-client").createRazorpayTestClient({enabled:true,keyId:source.TASK8_SAAS_TEST_KEY_ID,
      keySecret:source.TASK8_SAAS_TEST_KEY_SECRET,accountId,credentialVersion,webhookSecret:source.TASK8_SAAS_TEST_WEBHOOK_SECRET,fetchImpl:globalThis.fetch});
    result.resolveClient=async(account,version)=>{check(account===accountId&&version===credentialVersion,"TASK8_PROVIDER_CREDENTIAL_BINDING_MISMATCH");return client;};
    result.resolveBinding=async(publicHandle)=>publicHandle===handle?Object.freeze({accountId,credentialVersion}):null;
    if(config.review){
      const checkout=require("./provider-mandate-proof").createProviderTestCheckoutProof({keyId:source.TASK8_SAAS_TEST_KEY_ID,keySecret:source.TASK8_SAAS_TEST_KEY_SECRET,accountId,credentialVersion});
      result.resolveCheckout=async(account,version)=>{check(account===accountId&&version===credentialVersion,"TASK8_PROVIDER_CREDENTIAL_BINDING_MISMATCH");return checkout;};
    }
    if(config.bootstrap){
      const encoded=source.TASK8_SAAS_TEST_ACCOUNT_PROOF_BASE64,signature=source.TASK8_SAAS_TEST_ACCOUNT_PROOF_SIGNATURE,eventId=source.TASK8_SAAS_TEST_ACCOUNT_PROOF_EVENT_ID,reference=source.TASK8_SAAS_TEST_ACCOUNT_PROOF_REFERENCE;
      check(typeof encoded==="string"&&encoded.length>0&&encoded.length<=10924&&/^[A-Za-z0-9+/]+={0,2}$/.test(encoded));
      const bytes=Buffer.from(encoded,"base64");check(bytes.length>0&&bytes.length<=8192&&bytes.toString("base64")===encoded);
      check(typeof signature==="string"&&/^[a-f0-9]{64}$/.test(signature)&&typeof eventId==="string"&&/^[A-Za-z0-9_-]{1,120}$/.test(eventId)&&typeof reference==="string"&&/^[A-Za-z0-9._:-]{8,120}$/.test(reference));
      const webhookSecret=source.TASK8_SAAS_TEST_WEBHOOK_SECRET;
      result.resolveAccountProof=async(account,version,ref)=>{check(account===accountId&&version===credentialVersion&&ref===reference,"TASK8_PROVIDER_BOOTSTRAP_ACCOUNT_PROOF_INVALID");return{rawBody:Buffer.from(bytes),signature,eventId,webhookSecret};};
    }
  }
  if(config.publication)result.invalidatePublication=async effect=>{
    const cache=require("../utils/public-route-cache");
    for(const kind of["hotel","menu","gallery","testimonials","popup-notification","rooms"])cache.invalidateCachedPublicRoutePrefix(kind+":"+effect.propertySlug+":");
  };
  return result;
}
function headers(res){res.set("Cache-Control","no-store");res.set("X-Content-Type-Options","nosniff");res.removeHeader("X-Powered-By");}
function reply(res,status,code){return res.status(status).json({success:false,code});}
function corsBoundary(origins,webhook=false){
  const allowed=new Set(origins),methods=new Set(["GET","POST"]),headersAllowed=new Set(["authorization","content-type","accept"]);
  return(req,res,next)=>{
    headers(res);
    if(typeof req.url!=="string"||req.url.length>4096)return reply(res,400,"TASK8_HOSTED_INPUT_INVALID");
    const origin=req.headers.origin;
    if(webhook){if(origin!==undefined)return reply(res,403,"TASK8_HOSTED_ORIGIN_REJECTED");if(req.method!=="POST")return reply(res,405,"TASK8_HOSTED_METHOD_REJECTED");return next();}
    res.vary("Origin");
    if(origin!==undefined&&(typeof origin!=="string"||!allowed.has(origin)))return reply(res,403,"TASK8_HOSTED_ORIGIN_REJECTED");
    if(req.method==="OPTIONS"){
      const method=req.headers["access-control-request-method"],raw=req.headers["access-control-request-headers"];
      if(typeof origin!=="string"||!allowed.has(origin)||!methods.has(method)||raw!==undefined&&(typeof raw!=="string"||raw.length>512))return reply(res,403,"TASK8_HOSTED_PREFLIGHT_REJECTED");
      const requested=raw?raw.split(",").map(value=>value.trim().toLowerCase()):[];
      if(requested.length>6||requested.some(value=>!headersAllowed.has(value)))return reply(res,403,"TASK8_HOSTED_PREFLIGHT_REJECTED");
      res.set("Access-Control-Allow-Origin",origin);res.set("Access-Control-Allow-Credentials","true");res.set("Access-Control-Allow-Methods","GET, POST, OPTIONS");
      res.set("Access-Control-Allow-Headers","Authorization, Content-Type, Accept");res.vary("Access-Control-Request-Method");res.vary("Access-Control-Request-Headers");return res.status(204).end();
    }
    if(!methods.has(req.method))return reply(res,405,"TASK8_HOSTED_METHOD_REJECTED");
    if(req.method==="POST"&&typeof origin!=="string")return reply(res,403,"TASK8_HOSTED_ORIGIN_REJECTED");
    if(origin!==undefined){res.set("Access-Control-Allow-Origin",origin);res.set("Access-Control-Allow-Credentials","true");}
    return next();
  };
}
const installed=new WeakSet();
function installHostedTask8Test(app,{source={},loadDependencies=defaultDependencies,scheduleTimeout=setTimeout,cancelTimeout=clearTimeout,
  scheduleDispatch=setTimeout,cancelDispatch=clearTimeout}={}){
  check(app&&typeof app.use==="function","TASK8_HOSTED_APP_REQUIRED");check(!installed.has(app),"TASK8_HOSTED_ALREADY_INSTALLED");
  const stores=[],providerSchedulers=[];let closed=false,closing=false,closePromise,config,domain,provider,recovery,scheduler,bootstrapRouter,bootstrapWorkflow,bootstrapScheduler,review,publication,inFlight=0;
  const close=()=>{
    if(closePromise)return closePromise;closing=true;for(const store of stores)store.shutdown?.();
    closePromise=(async()=>{try{await Promise.all([...(scheduler?[scheduler]:[]),...(bootstrapScheduler?[bootstrapScheduler]:[]),...providerSchedulers].map(current=>current.stop()));}finally{closed=true;}})();return closePromise;
  };
  const disabled=code=>(req,res)=>{headers(res);return reply(res,503,code);};
  const allOff=()=>Object.freeze({domains:false,provider:false,bootstrap:false,review:false,publication:false,bootstrapDispatch:false,projection:false,dispatch:false,providerDispatch:false,recovery:false});
  const disabledCode=kind=>({domains:"TASK8_DOMAIN_DISABLED",bootstrap:"TASK8_PROVIDER_BOOTSTRAP_DISABLED",review:"TASK8_PROVIDER_REVIEW_DISABLED",publication:"TASK8_DOMAIN_PUBLICATION_DISABLED",recovery:"TASK8_PROVIDER_RECOVERY_DISABLED"}[kind]||"TASK8_PROVIDER_DISABLED");
  const fallback=code=>{close();for(const prefix of Object.values(PATHS))app.use(prefix,disabled(code));installed.add(app);return Object.freeze({configurationValid:false,features:allOff(),readiness:()=>Object.freeze({ready:false,issue:"TASK8_HOSTED_CONFIGURATION_INVALID"}),close});};
  try{config=readHostedTask8TestConfig(source);}catch{return fallback("TASK8_HOSTED_CONFIGURATION_INVALID");}
  if(!config.domains&&!config.provider&&!config.bootstrap){for(const [kind,prefix]of Object.entries(PATHS))app.use(prefix,disabled(disabledCode(kind)));installed.add(app);return Object.freeze({configurationValid:true,features:allOff(),readiness:()=>null,close});}
  const scope=new AsyncLocalStorage();
  const active=()=>{const current=scope.getStore();if(closed||current&&current.active!==true)throw fault("TASK8_HOSTED_OUTCOME_UNCONFIRMED");};
  // An HTTP deadline cannot undo an RPC that the database already accepted.
  // Keep its admission slot until it settles; reject every subsequent SQL entry.
  const release=current=>{if(current.finished&&current.pending===0&&!current.released){current.released=true;inFlight--;}};
  const tracked=async operation=>{
    active();const current=scope.getStore();if(current)current.pending++;
    try{const result=await operation();active();return result;}
    finally{if(current){current.pending--;release(current);}}
  };
  const deadline=(req,res,next)=>{
    headers(res);
    if(closing||closed)return reply(res,503,"TASK8_HOSTED_UNAVAILABLE");
    if(inFlight>=config.inFlightLimit)return reply(res,503,"TASK8_HOSTED_CAPACITY_EXCEEDED");
    const current={active:true,pending:0,finished:false,released:false};inFlight++;let timer;
    const end=res.end,json=res.json;
    const cleanup=()=>{current.active=false;current.finished=true;if(timer!==undefined){cancelTimeout(timer);timer=undefined;}release(current);};
    res.end=function(...args){cleanup();return end.apply(this,args);};
    res.json=function(...args){if(!current.active)return this;return json.apply(this,args);};
    req.once("aborted",cleanup);res.once("close",cleanup);
    try{timer=scheduleTimeout(()=>{if(!current.active)return;current.active=false;timer=undefined;
      if(!res.headersSent&&!res.writableEnded){res.status(503);json.call(res,{success:false,code:"TASK8_HOSTED_OUTCOME_UNCONFIRMED"});}},config.deadlineMs);timer?.unref?.();}
    catch{cleanup();return reply(res,503,"TASK8_HOSTED_UNAVAILABLE");}
    return scope.run(current,next);
  };
  try{
    check(typeof loadDependencies==="function"&&typeof scheduleTimeout==="function"&&typeof cancelTimeout==="function");
    const deps=loadDependencies(config,source);check(object(deps)&&typeof deps.transaction==="function");
    const transaction=(work,options)=>tracked(()=>deps.transaction(client=>{
      active();
      const guarded=new Proxy(client,{get(target,key){if(key==="query")return(...args)=>{active();return target.query(...args);};return Reflect.get(target,key,target);}});
      return work(guarded);
    },options));
    const methods=["verifyAccessToken","validateSession","assertAccessPrincipalBinding","getAdminLoginPrincipal"];
    check(object(deps.sessions)&&methods.every(name=>typeof deps.sessions[name]==="function")&&typeof deps.compare==="function");
    const sessions=Object.freeze(Object.fromEntries(methods.map(name=>[name,(...args)=>tracked(()=>{
      if(name==="validateSession"||name==="getAdminLoginPrincipal")return deps.sessions[name](...args,{transaction});
      return deps.sessions[name](...args);
    })])));
    const compare=(...args)=>tracked(()=>deps.compare(...args));
    const resolveClient=(...args)=>tracked(async()=>{
      const client=await deps.resolveClient(...args);active();check(object(client),"TASK8_PROVIDER_CREDENTIAL_BINDING_MISMATCH");
      const guarded={provider:client.provider,mode:client.mode,accountId:client.accountId,credentialVersion:client.credentialVersion};
      for(const name of ["createPlan","createSubscription","cancelSubscription","fetchPlan","fetchSubscription","fetchPayment","fetchInvoice","listSubscriptions"])
        if(typeof client[name]==="function")guarded[name]=(...input)=>tracked(()=>client[name](...input));
      if(typeof client.verifyWebhook==="function")guarded.verifyWebhook=(...input)=>{active();return client.verifyWebhook(...input);};
      return Object.freeze(guarded);
    });
    const {rateLimit,MemoryStore}=require("express-rate-limit");
    const limiter=limit=>{const store=new MemoryStore();stores.push(store);return rateLimit({windowMs:60000,limit,store,standardHeaders:true,legacyHeaders:false,
      handler:(_req,res)=>reply(res,429,"TASK8_HOSTED_CAPACITY_EXCEEDED")});};
    const adminLimit=limiter(config.adminLimit),stepupLimit=limiter(Math.min(8,config.adminLimit)),webhookLimit=limiter(config.webhookLimit);
    const admitAdmin=(req,res,next)=>adminLimit(req,res,error=>{if(error)return next(error);if(["/step-up","/schedule-step-up"].includes(req.url.split("?",1)[0]))return stepupLimit(req,res,next);return next();});
    if(config.domains)domain=require("./domain-verification-composition").createDomainVerificationComposition({enabled:true,transaction,sessions,compare,allowedOrigins:config.origins,admitAdmin,createProbe:deps.createProbe});
    const boundary=require("./platform-admin-boundary").createPlatformAdminBoundary({enabled:true,sessions,compare});
    if(config.provider){
      check(typeof deps.resolveClient==="function"&&typeof deps.resolveBinding==="function");
      const workflow=require("./provider-test-workflow").createProviderTestWorkflow({enabled:true,store:require("./provider-test-store").createProviderTestStore(transaction),
        resolveClient,reauthenticate:boundary.reauthenticate,projectionEnabled:config.projection,
        projectionStore:config.projection?require("./provider-test-projection-store").createProviderTestProjectionStore(transaction):undefined});
      const factories=require("./provider-test-router");
      provider={admin:factories.createProviderTestAdminRouter({enabled:true,workflow,requirePlatformSession:boundary.requirePlatformSession,allowedOrigins:config.origins,admitAdmin}),
        webhook:factories.createProviderTestWebhookRouter({enabled:true,workflow,resolveBinding:(...args)=>tracked(()=>deps.resolveBinding(...args)),admitWebhook:webhookLimit}),
        dispatch:id=>workflow.dispatch(id),reconcile:id=>workflow.reconcile(id)};
      if(config.recovery){
        const recoveryWorkflow=require("./provider-recovery-workflow").createProviderRecoveryWorkflow({enabled:true,
          store:require("./provider-recovery-store").createProviderRecoveryStore(transaction),resolveClient,reauthenticate:boundary.reauthenticate});
        recovery=require("./provider-recovery-router").createProviderRecoveryAdminRouter({enabled:true,workflow:recoveryWorkflow,
          requirePlatformSession:boundary.requirePlatformSession,allowedOrigins:config.origins,admitAdmin});
      }
      if(config.review){
        check(typeof deps.resolveCheckout==="function");
        const workflow=require("./provider-review-workflow").createProviderReviewWorkflow({enabled:true,store:require("./provider-review-store").createProviderReviewStore(transaction),
          resolveClient,resolveCheckout:(...args)=>tracked(()=>deps.resolveCheckout(...args)),reauthenticate:boundary.reauthenticate});
        review=require("./provider-review-router").createProviderReviewAdminRouter({enabled:true,workflow,requirePlatformSession:boundary.requirePlatformSession,allowedOrigins:config.origins,admitAdmin});
      }
    }
    if(config.bootstrap){
      check(typeof deps.resolveClient==="function"&&typeof deps.resolveAccountProof==="function");
      bootstrapWorkflow=require("./provider-bootstrap-workflow").createProviderBootstrapWorkflow({enabled:true,store:require("./provider-bootstrap-store").createProviderBootstrapStore(transaction),
        resolveClient,resolveAccountProof:(...args)=>tracked(()=>deps.resolveAccountProof(...args)),reauthenticate:boundary.reauthenticate});
      bootstrapRouter=require("./provider-bootstrap-router").createProviderBootstrapAdminRouter({enabled:true,workflow:bootstrapWorkflow,requirePlatformSession:boundary.requirePlatformSession,allowedOrigins:config.origins,admitAdmin});
      if(config.bootstrapDispatch)bootstrapScheduler=require("./provider-bootstrap-scheduler").createProviderBootstrapScheduler({enabled:true,workflow:bootstrapWorkflow,schedule:scheduleDispatch,cancel:cancelDispatch});
    }
    if(config.publication){
      check(typeof deps.invalidatePublication==="function");
      const workflow=require("./domain-publication-workflow").createDomainPublicationWorkflow({enabled:true,store:require("./domain-publication-store").createDomainPublicationStore(transaction),
        reauthenticate:boundary.reauthenticate,invalidate:(...args)=>tracked(()=>deps.invalidatePublication(...args))});
      publication=require("./domain-publication-router").createDomainPublicationAdminRouter({enabled:true,workflow,requirePlatformSession:boundary.requirePlatformSession,allowedOrigins:config.origins,admitAdmin});
    }
    if(config.dispatch){
      const store=require("./domain-dispatch-store").createDomainDispatchStore(transaction);
      const worker=require("./domain-verification-worker").createDomainVerificationWorker({enabled:true,observe:domain.observe});
      scheduler=require("./domain-dispatch-scheduler").createDomainDispatchScheduler({enabled:true,discover:store.discover,worker,
        batchSize:config.dispatchBatchSize,budgetMs:config.dispatchBudgetMs,intervalMs:config.dispatchIntervalMs,
        schedule:scheduleDispatch,cancel:cancelDispatch});
    }
    if(config.providerDispatch){
      const store=require("./provider-dispatch-store").createProviderDispatchStore(transaction);
      const {createProviderDispatchWorker}=require("./provider-dispatch-worker");
      const {createProviderDispatchScheduler}=require("./provider-dispatch-scheduler");
      for(const kind of["intent","inbox"]){
        const worker=createProviderDispatchWorker({enabled:true,kind,dispatchIntent:provider.dispatch,reconcileEvent:provider.reconcile});
        providerSchedulers.push(createProviderDispatchScheduler({enabled:true,kind,discover:store.discover,worker,
          batchSize:config.providerDispatchBatchSize,budgetMs:config.providerDispatchBudgetMs,intervalMs:config.providerDispatchIntervalMs,
          schedule:scheduleDispatch,cancel:cancelDispatch}));
      }
    }
    // All dependencies and routers are validated before the first mount.
    const notFound=(_req,res)=>reply(res,404,"TASK8_HOSTED_ROUTE_NOT_FOUND");
    const safeError=(_error,_req,res,_next)=>{if(!res.headersSent&&!res.writableEnded)return reply(res,503,"TASK8_HOSTED_UNAVAILABLE");};
    app.use(PATHS.domains,...(domain?[deadline,corsBoundary(config.origins),domain.adminRouter,notFound,safeError]:[disabled("TASK8_DOMAIN_DISABLED")]));
    app.use(PATHS.provider,...(provider?[deadline,corsBoundary(config.origins),provider.admin,notFound,safeError]:[disabled("TASK8_PROVIDER_DISABLED")]));
    app.use(PATHS.webhook,...(provider?[deadline,corsBoundary([],true),provider.webhook,notFound,safeError]:[disabled("TASK8_PROVIDER_DISABLED")]));
    app.use(PATHS.recovery,...(recovery?[deadline,corsBoundary(config.origins),recovery,notFound,safeError]:[disabled("TASK8_PROVIDER_RECOVERY_DISABLED")]));
    app.use(PATHS.bootstrap,...(bootstrapRouter?[deadline,corsBoundary(config.origins),bootstrapRouter,notFound,safeError]:[disabled(disabledCode("bootstrap"))]));
    app.use(PATHS.review,...(review?[deadline,corsBoundary(config.origins),review,notFound,safeError]:[disabled(disabledCode("review"))]));
    app.use(PATHS.publication,...(publication?[deadline,corsBoundary(config.origins),publication,notFound,safeError]:[disabled(disabledCode("publication"))]));
    installed.add(app);
    if(scheduler)scheduler.start();
    for(const current of providerSchedulers)current.start();
    if(bootstrapScheduler)bootstrapScheduler.start();
    const trusted=operation=>(...args)=>{check(!closing&&!closed,"TASK8_HOSTED_UNAVAILABLE");return operation(...args);};
    const readiness=()=>{
      const result=(ready,issue="")=>Object.freeze({ready,issue});
      if(closing||closed)return result(false,"TASK8_HOSTED_CLOSING");
      if(config.dispatch){
        try{const state=scheduler.status();if(state.enabled!==true||state.running!==true||state.last?.outcome==="stopped")return result(false,"TASK8_DOMAIN_DISPATCH_NOT_RUNNING");}
        catch{return result(false,"TASK8_DOMAIN_DISPATCH_NOT_RUNNING");}
      }
      if(config.providerDispatch){
        try{for(const current of providerSchedulers){const state=current.status();if(state.enabled!==true||state.running!==true||state.last?.outcome==="stopped")return result(false,"TASK8_PROVIDER_DISPATCH_NOT_RUNNING");}}
        catch{return result(false,"TASK8_PROVIDER_DISPATCH_NOT_RUNNING");}
      }
      if(config.bootstrapDispatch){try{const state=bootstrapScheduler.status();if(state.enabled!==true||state.running!==true||state.last?.outcome==="stopped")return result(false,"TASK8_PROVIDER_BOOTSTRAP_NOT_RUNNING");}catch{return result(false,"TASK8_PROVIDER_BOOTSTRAP_NOT_RUNNING");}}
      return result(true);
    };
    return Object.freeze({configurationValid:true,features:Object.freeze({domains:config.domains,provider:config.provider,bootstrap:config.bootstrap,review:config.review,publication:config.publication,bootstrapDispatch:config.bootstrapDispatch,projection:config.projection,dispatch:config.dispatch,providerDispatch:config.providerDispatch,recovery:config.recovery}),
      ...(domain?{domain:Object.freeze({observe:trusted(domain.observe)})}:{}),...(provider?{provider:Object.freeze({dispatch:trusted(provider.dispatch),reconcile:trusted(provider.reconcile)})}:{}),
      ...(scheduler?{domainDispatch:Object.freeze({status:()=>scheduler.status()})}:{}),
      ...(bootstrapWorkflow?{bootstrap:Object.freeze({execute:trusted(bootstrapWorkflow.execute),discover:trusted(bootstrapWorkflow.discover)})}:{}),
      ...(bootstrapScheduler?{bootstrapDispatch:Object.freeze({status:()=>bootstrapScheduler.status()})}:{}),
      ...(config.providerDispatch?{providerDispatch:Object.freeze({status:()=>Object.freeze(Object.fromEntries(providerSchedulers.map(current=>{const state=current.status();return[state.kind,state];})))})}:{}),readiness,close});
  }catch{return fallback("TASK8_HOSTED_CONFIGURATION_INVALID");}
}

module.exports={installHostedTask8Test,readHostedTask8TestConfig,PATHS};
