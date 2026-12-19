"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {randomUUID,createHash}=require("node:crypto");
Object.assign(process.env,{NODE_ENV:"test",SUPABASE_URL:"https://fixture.invalid",
  SUPABASE_SERVICE_ROLE_KEY:randomUUID(),JWT_SECRET:randomUUID(),
  TASK8_CONTROL_PLANE_ENABLED:"true",TASK8_ENTITLEMENT_ENFORCEMENT_ENABLED:"true"});
const {env}=require("../config/env");
const {productionMerchantRuntime,merchantReady,matchesCheckout}=require("../payments/commercial-checkout");
const {productionGatewayChecks}=require("../utils/production-gateway-checks");
const {resolvePaymentGateway,PURPOSES}=require("../payments/payment-gateway-resolver");
const {guestOriginHost,guestOrdering}=require("../saas/site-origin");
const {createDomainVerificationProbe}=require("../saas/domain-verification-probe");
const scope={tenantId:randomUUID(),propertyId:11};
const account={resolution_mode:"PER_PROPERTY",mode:"LIVE",account_status:"ACTIVE",
  configured:true,secret_configured:true,webhook_configured:true,webhook_ref:"fixture",
  gateway_account_id:randomUUID(),merchant_ref:"property",credential_ref:"v1",key_id:"rzp_live_fixture",key_secret:"fixture"};
const policy={mode:"LIVE",resolution_mode:"PER_PROPERTY"};
const repository={getPropertyPolicy:async()=>policy,resolveActiveCredential:async()=>account,
  resolveBoundCredential:async()=>account};
const fixture={...scope,provider:"razorpay",purpose:PURPOSES.NEW_PAYMENT,repository};
const production={isProduction:true,authSessionIssuanceEnabled:true,authRbacEnforcementEnabled:true,
  authRefreshCookieSecure:true,perHotelPaymentGatewayEnabled:true,perHotelPaymentGatewayRequireExplicitPolicy:true,
  paymentGatewayEnabled:true,paymentWebhookWorkerEnabled:true};
test("commercial decisions require a healthy production runtime, no global credential or TEST fallback",async t=>{
  t.mock.method(global,"fetch",async()=>assert.fail("real network not allowed"));
  Object.assign(env,production);
  assert(productionMerchantRuntime());
  for(const k of Object.keys(production)){
    env[k]=false;
    assert.equal(productionMerchantRuntime(),false);
    env[k]=true;
  }
  for(const k of Object.keys(account).filter(k=>k!=="key_secret")) assert(!merchantReady({...account,[k]:null}),k);
  assert(merchantReady(account));
  assert(!merchantReady({...account,mode:"TEST"}));
  const create=patch=>resolvePaymentGateway({...fixture,commercialCheckout:true,...patch});
  for(const patch of [{mode:"TEST"},{mode:null},{resolution_mode:"LEGACY_GLOBAL"}])
    await assert.rejects(create({repository:{...repository,getPropertyPolicy:async()=>({...policy,...patch})}}));
  await assert.rejects(create({commercialCheckout:false}));
  const binding=await create({});
  assert(matchesCheckout("cash",binding,binding));
  assert(!matchesCheckout("legacy",binding,binding));
  assert(!matchesCheckout("on",binding,binding));
  for(const patch of [{gatewayAccountId:randomUUID()},{mode:"TEST"},{kind:"LEGACY_GLOBAL"},
    {adapter:{...binding.adapter,credentialRef:"other"}}]) assert(!matchesCheckout("cash",{...binding,...patch},binding));
  const intent={tenant_id:scope.tenantId,property_id:scope.propertyId,provider:"razorpay",...account};
  env.paymentGatewayEnabled=false;
  const verify=paymentIntent=>resolvePaymentGateway({...fixture,purpose:PURPOSES.VERIFY,paymentIntent});
  assert.equal((await verify(intent)).adapter.credentialRef,"v1");
  await assert.rejects(verify({...intent,tenant_id:randomUUID()}));
  await assert.rejects(verify({...intent,gateway_account_id:randomUUID()}));
  await assert.rejects(binding.adapter.createLiveRefund("pay_fixture",100,randomUUID()));
  assert.equal(global.fetch.mock.calls.length,0);
});
test("hosted TEST credentials are only allowed under explicit property routing",()=>{
  const cfg={razorpayKeyId:"rzp_test_example",razorpayWebhookSecret:"fixture",razorpayApiBaseUrl:"https://api.razorpay.com/v1"};
  assert(productionGatewayChecks(cfg).key);
  assert(productionGatewayChecks({...cfg,perHotelPaymentGatewayEnabled:true}).key);
  assert.equal(productionGatewayChecks({...cfg,...production}).key,"");
});
test("guest methods and payment origins stay narrowly scoped",()=>{
  const settings={customerOrderingEnabled:true,secureOnlinePaymentEnabled:true,cashOnDeliveryEnabled:true};
  const opts=guestOrdering(settings,"cash",true);
  assert(opts.secureOnlinePaymentEnabled && opts.cashOnDeliveryEnabled && !opts.manualUpiPaymentEnabled && !opts.whatsappOrderingEnabled);
  for(const state of ["off","on",null])assert(!guestOrdering(settings,state,true).secureOnlinePaymentEnabled);
  for(const key of ["customerOrderingEnabled","secureOnlinePaymentEnabled"])
    assert(!guestOrdering({...settings,[key]:false},"cash",true).secureOnlinePaymentEnabled);
  const host="fixture.servehotels.xyz";
  const req=(path,method="POST")=>guestOriginHost({path,method,headers:{origin:"https://"+host}});
  for(const path of ["init","fail","verify","reconcile"])
    for(const method of ["POST","OPTIONS"])assert.equal(req("/api/payments/"+path,method),host);
  assert.equal(req("/api/payments/readiness","GET"),host);
  for(const path of ["webhook","init/other","refund","readiness"])assert.equal(req("/api/payments/"+path),"");
});
test("proxied host must match every ingress address and still needs a valid TLS manifest",async()=>{
  const probe=async(hostname,unique)=>{
    const hash=createHash("sha256").update("proof").digest("hex");
    const p=createDomainVerificationProbe({enabled:true,expectedIngress:"www.servehotels.xyz",
      expectedManifestSha256:hash,authorizeJob:()=>true,request:()=>{throw Error("offline")},
      resolverFactory:()=>({resolveTxt:async()=>[["proof"]],resolveCname:async()=>[],resolve6:async()=>[],cancel(){},
        resolve4:async name=>[{address:"104.21.25.233",ttl:120},...(unique&&name!==hostname?[{address:"172.67.134.225",ttl:120}]:[])]})});
    return p.probe({hostname,tenantId:randomUUID(),propertyId:"2",domainId:randomUUID(),revision:1,
      expiresAt:new Date(Date.now()+60000).toISOString(),challengeDigest:hash});
  };
  assert(!(await probe("fixture.servehotels.xyz",true)).ingressVerified);
  assert(!(await probe("fixture.other.xyz",false)).ingressVerified);
  const same=await probe("fixture.servehotels.xyz",false);
  assert(same.ingressVerified && !same.tlsReady && !same.frontendBuildVerified);
});
