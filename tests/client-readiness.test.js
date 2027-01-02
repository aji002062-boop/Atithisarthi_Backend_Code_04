"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {randomUUID,createHash}=require("node:crypto");
Object.assign(process.env,{NODE_ENV:"test",SUPABASE_URL:"https://fixture.invalid",
  SUPABASE_SERVICE_ROLE_KEY:randomUUID(),JWT_SECRET:randomUUID()});
const {input,previewTerms}=require("../saas/term-rehearsal");
const {releaseCheck,inspectDomain}=require("../saas/release-check");
const {refundWebhook}=require("../payments/refund-webhook");
const {schema,compareSettlement}=require("../payments/settlement-check");
const {createRazorpayCredentialAdapter}=require("../utils/payment-gateway");
const tenantId=randomUUID(),contractId=randomUUID(),domainId=randomUUID();
const selection={tenantId,contractId,amountMinor:199900,planVersionId:randomUUID()};
const tenant={tenantId,privateClient:true,propertyId:"7",managed:true,state:"approved_for_test",isPubliclyActive:false,revision:4};
test("preview refuses scope overrides, real receipt attributes, malformed amounts and stale contracts",async()=>{
  const q={...selection,password:"fixture-only"};
  assert(input.safeParse(q).success);
  for(const change of [{reference:"real"},{amountMinor:0},{confirmed:true},{mode:"offline"},{tenantId:"x"}])
    assert(!input.safeParse({...q,...change}).success);
  let calls=0;
  await assert.rejects(previewTerms({query:async()=>{calls++;return {rows:[{result:{tenant,subscription:{contractId:randomUUID()}}}]};}},{},selection));
  assert.equal(calls,1);
});
test("GST rehearsal rejects a supplied price, a second action and non-private or published businesses",async()=>{
  const preview={tenantId,contractId,includeGst:true,password:"fixture-only"};
  assert(input.safeParse(preview).success);
  for(const extra of [{planVersionId:randomUUID()},{amountMinor:1},{includePrivateReview:true},{reference:"x"},{supplier:{}}])
    assert(!input.safeParse({...preview,...extra}).success);
  const qa={...tenant,managed:true,legacyEnrolled:false,displayName:"Example QA",propertySlug:"qa-demo",commercialActivation:false,state:"suspended"};
  for(const extra of [{privateClient:false},{state:"approved_for_test"},{commercialActivation:true},{legacyEnrolled:true},
    {propertySlug:"live-business"},{displayName:"Current hotel"},{isPubliclyActive:true}]){
    const history=[];
    const before={tenant:{...qa,...extra},subscription:{contractId,status:"expired",recordedStatus:"trialing",contract:{}},
      release:{publicEnabled:false},invoices:[]};
    await assert.rejects(previewTerms({query:async sql=>{history.push(sql);return {rows:[{result:before}]};}},
      {},{tenantId,contractId,includeGst:true}));
    assert(history.every(sql=>sql.startsWith("select saas_control.execute")||sql.startsWith("SAVEPOINT")||sql.startsWith("ROLLBACK")));
  }
});
test("preview always discards intermediate writes even on failed grants",async()=>{
  const calls=[];
  const client={query:async sql=>{
    calls.push(sql);
    if(sql.includes("issue_stepup"))throw new Error("grant denied");
    return {rows:[{result:{tenant,subscription:{contractId}}}]};
  }};
  await assert.rejects(previewTerms(client,{},selection),/grant denied/);
  assert.equal(calls.at(-1),"ROLLBACK TO SAVEPOINT private_term_preview");
});
test("zero-tax QA receipt requires an unpublished trial, same plan, separate preview and unregistered supplier",async()=>{
  const plan={planVersionId:selection.planVersionId,currency:"INR",amountMinor:selection.amountMinor,taxReviewed:true,taxBps:0};
  const q={...selection,includeQaReceipt:true};
  const body={...q,password:"fixture-password"};
  assert(input.safeParse(body).success);
  for(const change of [{includePrivateReview:true},{includeGst:true},{invoiceId:randomUUID()},{reference:"receipt"},{paid:true}])
    assert(!input.safeParse({...body,...change}).success);
  const before={
    tenant:{...tenant,displayName:"Private QA client",propertySlug:"qa-only",commercialActivation:false,legacyEnrolled:false},
    subscription:{contractId,status:"trialing",recordedStatus:"trialing",contract:plan},
    invoices:[],domains:[],release:{publicEnabled:false}
  };
  for(const replacement of [
    ...[{commercialActivation:true},{isPubliclyActive:true},{legacyEnrolled:true},{state:"suspended"},
        {privateClient:false},{propertySlug:"ordinary"},{displayName:"Other"}].map(change=>({tenant:{...before.tenant,...change}})),
    ...[{taxReviewed:false},{taxBps:1800},{planVersionId:randomUUID()},{amountMinor:1}]
      .map(change=>({subscription:{...before.subscription,contract:{...plan,...change}}})),
    {subscription:{...before.subscription,status:"paid_active"}},{domains:[{}]},{invoices:[{}]},{release:{publicEnabled:true}},{}
  ]){
    let writes=0;
    const db={query:async(sql,args)=>{
      if(sql.includes("legal_billing"))return {rows:[{result:{supplier:{mode:"regular"},issued:[]}}]};
      if(args?.[2]!=="tenants.get")writes++;
      return {rows:[{result:{...before,...replacement}}]};
    }};
    await assert.rejects(previewTerms(db,{},q),/Invalid subscription preview/);
    assert.equal(writes,0);
  }
});
test("release check cannot promote staff-only clients, expired terms or simulated TLS",()=>{
  const detail={tenant,release:{website:true,profileExists:true,reviewed:true,releaseDomain:domainId,publicEnabled:true},
    subscription:{status:"paid_active",periodEndsAt:"2020-01-01"},readiness:{configurationReady:true,subscriptionEligible:true},
    domains:[{domainId,state:"revoked",tlsReady:true}]};
  const {checks}=releaseCheck(detail,tenantId);
  for(const k of ["approvedForPublicUse","privateRestrictionCleared","domain","subscription","tls"])assert.equal(checks[k],false);
  assert.throws(()=>releaseCheck(detail,randomUUID()));
});
test("domain observation requires fresh confirmed scope and rejects stale evidence",async()=>{
  const cmd={operation:"domains.verify",payload:{tenantId,domainId,evidenceDigest:"a".repeat(64),simulation:false}};
  const proof={domainId,ownershipVerified:true};
  const detail={tenant,domains:[{hostname:"qa.servehotels.xyz",domainId,ownershipCheckedAt:new Date().toISOString()}]};
  let hits=0;
  const opts={manifestHash:async()=>"b".repeat(64),createProbe:({authorizeJob})=>({probe:async job=>{
    assert(authorizeJob(job));assert(!authorizeJob({...job,hostname:"different.org"}));hits++;
    return {ingressVerified:true,tlsReady:true,frontendBuildVerified:true};
  }})};
  const store={execute:async()=>detail};
  assert.equal((await inspectDomain(store,{},cmd,{...proof,replayed:true},opts)).build,false);
  assert.equal(hits,0);
  assert.equal((await inspectDomain(store,{},cmd,proof,opts)).build,true);
  let count=0;
  assert.equal((await inspectDomain({execute:async()=>count++?{...detail,domains:[]}:detail},{},cmd,proof,opts)).build,false);
});
const i={id:randomUUID(),gateway_account_id:randomUUID(),hotel_slug:"qa",tenant_id:tenantId,property_id:7,
  provider:"razorpay",merchant_ref:"mer",credential_ref:"cred",operation:"FOOD_ORDER_PAYMENT",expected_amount_minor:3150,
  provider_order_id:"order_1",provider_payment_id:"pay_1",currency:"INR",payment_currency:"INR",payment_amount:"31.50",
  status:"PAID",payment_status:"paid",order_id:101,gateway_order_id:"order_1",gateway_payment_id:"pay_1",payment_verified_at:"verified"};
test("settlement requires exact original payment, reconciliation and entire bank credit",async()=>{
  const row={type:"payment",entity_id:"pay_1",order_id:"order_1",currency:"INR",amount:3150,settled:true,on_hold:false,
    settlement_id:"setl_12",settlement_utr:"ABCDE01"};
  const options={intentId:i.id,day:"2025-02-01",bankCreditMinor:65000,utrDigest:createHash("sha256").update(row.settlement_utr).digest("hex")};
  const provider={settlementPage:async()=>[row],settlementById:async()=>({id:row.settlement_id,status:"processed",amount:65000,currency:"INR",utr:row.settlement_utr})};
  assert(schema.safeParse(options).success);
  assert(!schema.safeParse({...options,day:"2025-02-30"}).success);
  assert(await compareSettlement(i,provider,options));
  for(const patch of [{bankCreditMinor:3150},{utrDigest:"b".repeat(64)}])assert(!await compareSettlement(i,provider,{...options,...patch}));
  for(const patch of [{on_hold:true},{order_id:"order_2"},{amount:125},{settled:false}])
    assert(!await compareSettlement(i,{...provider,settlementPage:async()=>[{...row,...patch}]},options));
  assert(!await compareSettlement(i,{...provider,settlementPage:async()=>[row,row]},options));
});
test("locked LIVE adapter refuses submissions before any network activity",async t=>{
  let calls=0;t.mock.method(global,"fetch",async()=>{calls++;throw Error("network disabled");});
  const a=createRazorpayCredentialAdapter({keyId:"rzp_live_fake",keySecret:randomUUID(),merchantRef:"x",credentialRef:"z"});
  await assert.rejects(a.createLiveRefund("pay_X",150,randomUUID()),/refused/);
  assert.equal(calls,0);
});
function fixture(){
  const row={request_id:randomUUID(),mode:"TEST",payment_id:"pay_1",amount_minor:100,status:"unknown"};
  const refund={id:"rfnd_5",payment_id:"pay_1",amount:100,status:"processed",receipt:row.request_id,currency:"INR"};
  const event={provider:"razorpay",gateway_account_id:i.gateway_account_id,webhook_secret_ref:"signed",merchant_ref:"mer",
    tenant_id:tenantId,property_id:7,event_type:"refund.processed",payload:{event:"refund.processed",payload:{
      payment:{entity:{id:"pay_1",order_id:"order_1",currency:"INR",amount:3150,captured:true}},refund:{entity:refund}}}};
  const adapter={publicKeyId:"rzp_test_foo",merchantRef:"mer",credentialRef:"cred",listRefunds:async()=>[{...refund}],
    getPaymentStatus:async()=>({raw:{id:"pay_1",amount_refunded:refund.status==="processed"?100:0},
      providerOrderId:"order_1",currency:"INR",amountMinor:3150,status:"captured"})};
  const ledger=[row];
  const deps={resolve:async()=>({kind:"PER_PROPERTY",gatewayAccountId:i.gateway_account_id,mode:"TEST",adapter}),
    transaction:async(s,fn)=>fn({query:async sql=>({rows:sql.includes("from public.payment_intents")?[i]:ledger})}),
    record:async(s,r,remote)=>{assert.equal(r,row);row.status=remote.status;row.provider_refund_id=remote.id;}};
  return {row,event,refund,adapter,ledger,deps,run:()=>refundWebhook(event,{findForVerification:async()=>i},deps)};
}
test("a processed notification after a successful POST must independently reconcile both partial refunds without writing",async()=>{
  const f=fixture(),prior={...f.row,request_id:randomUUID(),provider_refund_id:"rfnd_prior",status:"processed"};
  f.ledger.push(prior);
  Object.assign(f.row,{provider_refund_id:f.refund.id,status:"processed"});
  f.deps.record=()=>assert.fail("terminal receipt was rewritten");
  const first={...f.refund,id:prior.provider_refund_id,receipt:prior.request_id};
  f.adapter.listRefunds=async()=>[first,f.refund];
  await assert.rejects(f.run(),/refunds differ/);
  const payment=await f.adapter.getPaymentStatus();
  payment.raw.amount_refunded=200;
  f.adapter.getPaymentStatus=async()=>payment;
  const result=await f.run();
  assert.equal(result.duplicate,true);assert.equal(result.reconciled,true);
  f.adapter.listRefunds=async()=>[f.refund];
  await assert.rejects(f.run(),/refunds differ/);
  f.adapter.listRefunds=async()=>[{...first,receipt:randomUUID()},f.refund];
  await assert.rejects(f.run());
});
test("a delayed pending creation notice cannot reverse a terminal refund or conceal a conflicting final state",async()=>{
  const f=fixture();
  Object.assign(f.row,{provider_refund_id:f.refund.id,status:"processed"});
  f.event.event_type=f.event.payload.event="refund.created";
  f.refund.status="pending";
  f.deps.record=()=>assert.fail("late event rewrote refund");
  assert.equal((await f.run()).duplicate,true);
  f.refund.status="failed";await assert.rejects(f.run());
});
test("unlinked signed inbox rows resolve the original property before the completion trigger copies ownership",async()=>{
  for(const type of ["refund.processed","refund.created"]){
    const f=fixture();
    Object.assign(f.event,{tenant_id:null,property_id:null,payment_intent_id:null,event_type:type});
    f.event.payload.event=type;
    const transaction=f.deps.transaction;
    f.deps.transaction=async(scope,fn)=>{
      assert.deepEqual(scope,{tenantId,propertyId:"7",propertySlug:"qa"});
      return transaction(scope,fn);
    };
    assert.equal((await f.run()).paymentIntentId,i.id);
    assert.equal(f.row.status,"processed");
  }
  for(const patch of [{gateway_account_id:randomUUID()},{merchant_ref:"other"},{payment_intent_id:randomUUID()},
    {tenant_id:tenantId},{property_id:7},{webhook_secret_ref:null}]){
    const f=fixture();Object.assign(f.event,{tenant_id:null,property_id:null,payment_intent_id:null},patch);
    let opened=false;f.deps.transaction=async()=>{opened=true;};
    await assert.rejects(f.run());assert.equal(opened,false);
  }
});
test("unresolved inbox count is restricted to the authenticated account and returns no event data",async()=>{
  const {WebhookInboxStore}=require("../payments/webhook-inbox-store");
  const gateway={gateway_account_id:i.gateway_account_id,merchant_ref:i.merchant_ref};
  const filters={};
  const store=new WebhookInboxStore({from(table){
    assert.equal(table,"payment_webhook_inbox");
    return {
      select(fields,opts){assert.equal(fields,"id");assert.deepEqual(opts,{head:true,count:"exact"});return this;},
      eq(k,v){filters[k]=v;return this;},is(k,v){filters[k]=v;return this;},
      in(k,v){assert.equal(k,"status");assert.deepEqual(v,["RECEIVED","PROCESSING","FAILED","DEAD_LETTER"]);return {count:2};}
    };
  }});
  assert.equal(await store.countUnlinked({}),0);assert.deepEqual(filters,{});
  assert.equal(await store.countUnlinked(gateway),2);
  assert.deepEqual(filters,{provider:"razorpay",...gateway,tenant_id:null,property_id:null,payment_intent_id:null});
});
test("refund worker matches a lost response and ignores a replay without dispatching",async()=>{
  const f=fixture();assert.equal((await f.run()).paymentIntentId,i.id);assert.equal(f.row.status,"processed");
  assert.equal((await f.run()).duplicate,true);
});
test("refund sync fails closed on unbound merchant, foreign tenant, provider mismatch or missing receipt",async()=>{
  for(const change of [{merchant_ref:"different"},{tenant_id:randomUUID()},{webhook_secret_ref:null},{property_id:8}]){
    const f=fixture();Object.assign(f.event,change);await assert.rejects(f.run());assert.equal(f.row.status,"unknown");
  }
  for(const change of [{amount:200},{receipt:null},{currency:"USD"},{payment_id:"pay_3"}]){
    const f=fixture();Object.assign(f.refund,change);await assert.rejects(f.run());
  }
  const f=fixture();f.adapter.listRefunds=async()=>[{...f.refund,status:"pending"}];await assert.rejects(f.run());
});
test("refund notification cannot import an auto-refund, incomplete balance or contradictory payment",async()=>{
  const auto=fixture();auto.event.payload.payload.payment.entity.captured=false;
  await assert.rejects(auto.run());
  for(const patch of [{raw:{id:"pay_1",amount_refunded:0}},{providerOrderId:"order_2"},{status:"failed"}]){
    const f=fixture(), current=await f.adapter.getPaymentStatus();
    f.adapter.getPaymentStatus=async()=>({...current,...patch});
    await assert.rejects(f.run());assert.equal(f.row.status,"unknown");
  }
  const f=fixture();f.refund.status="failed";
  await assert.rejects(f.run());
  f.event.event_type=f.event.payload.event="refund.failed";
  await f.run();assert.equal(f.row.status,"failed");assert.equal((await f.run()).duplicate,true);
});
test("inspect an open order through its original TEST merchant without capture or payment writes",async t=>{
  const {inspectOpenOrder}=require("../payments/owner-review");
  const adapter=createRazorpayCredentialAdapter({keyId:"rzp_test_fixture",keySecret:randomUUID(),
    apiBaseUrl:"https://fixture.invalid/v1",merchantRef:i.merchant_ref,credentialRef:i.credential_ref});
  const pending={...i,status:"PENDING",order_status:"payment_pending",payment_status:"unpaid",payment_verified_at:null,provider_payment_id:null};
  const binding={gatewayAccountId:i.gateway_account_id,kind:"PER_PROPERTY",mode:"TEST",adapter};
  let calls=0;
  const order={id:"order_1",entity:"order",status:"created",amount:3150,currency:"INR",attempts:0,amount_paid:0};
  t.mock.method(global,"fetch",async(url,opt)=>{
    assert.equal(url,"https://fixture.invalid/v1/orders/order_1");assert.equal(opt.method,"GET");
    assert.equal(opt.redirect,"error");calls++;return Response.json(order);
  });
  await assert.rejects(inspectOpenOrder(pending,{...binding,gatewayAccountId:randomUUID()}));
  await assert.rejects(inspectOpenOrder(i,binding));
  assert.equal(calls,0);
  assert.match((await inspectOpenOrder(pending,binding)).message,/created.*0 attempts.*0.00 paid.*Read only/);
  assert.equal(calls,1);order.amount_paid=-1;
  await assert.rejects(inspectOpenOrder(pending,binding));
});
test("credential rotation proves the same order and captured payment, including after a refund",async t=>{
  const adapter=createRazorpayCredentialAdapter({keyId:"rzp_test_fixture",keySecret:randomUUID(),
    apiBaseUrl:"https://fixture.invalid/v1",merchantRef:"merchant",credentialRef:"new"});
  const order={id:"order_1",entity:"order",status:"paid",amount:3150,currency:"INR"};
  const capture={id:"pay_1",entity:"payment",order_id:"order_1",amount:3150,currency:"INR",status:"captured"};
  let response=order,payment=capture;
  t.mock.method(global,"fetch",async(url,opts)=>{
    assert.equal(opts.redirect,"error");assert.equal(opts.method,"GET");
    if(url==="https://fixture.invalid/v1/orders/order_1")return Response.json(response);
    assert.equal(url,"https://fixture.invalid/v1/payments/pay_1");return Response.json(payment);
  });
  await adapter.verifyAccountOrder(i);
  for(const patch of [{id:"pay_2"},{order_id:"order_2"},{status:"failed"},{amount:3250},{currency:"USD"}]){
    payment={...capture,...patch};await assert.rejects(adapter.verifyAccountOrder(i));
  }
  payment={...capture,status:"refunded"};await adapter.verifyAccountOrder(i);
  for(response of [{items:[]},{...order,id:"order_2"},{...order,amount:0},{...order,currency:"USD"},{...order,status:"created"}])
    await assert.rejects(adapter.verifyAccountOrder(i));
  await adapter.verifyAccountOrder({...i,status:"CREATED",provider_payment_id:null});
});
