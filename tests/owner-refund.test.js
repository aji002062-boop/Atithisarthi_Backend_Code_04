"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {randomUUID:id}=require("node:crypto");
const fs=require("node:fs");
const {Pool}=require("pg");
const bcrypt=require("bcryptjs");

Object.assign(process.env,{NODE_ENV:"test",SUPABASE_URL:"https://fixture.invalid",SUPABASE_SERVICE_ROLE_KEY:id(),
  JWT_SECRET:id(),TASK8_CONTROL_PLANE_ENABLED:"true",TASK8_ENTITLEMENT_ENFORCEMENT_ENABLED:"true"});
const {env}=require("../config/env");
const {attachTenantRequestContext}=require("../utils/tenant-request-context");
const commercial=require("../payments/commercial-checkout");
const tenant=require("../utils/tenant-database");
const resolver=require("../payments/payment-gateway-resolver");
const {createRazorpayCredentialAdapter}=require("../utils/payment-gateway");

test("a LIVE key and client-supplied reservation cannot authorize a transfer",async t=>{
  t.mock.method(global,"fetch",async()=>assert.fail("unexpected network"));
  Object.assign(env,{isProduction:true,authSessionIssuanceEnabled:true,authRbacEnforcementEnabled:true,
    authRefreshCookieSecure:true,perHotelPaymentGatewayEnabled:true,perHotelPaymentGatewayRequireExplicitPolicy:true,
    paymentGatewayEnabled:true,paymentWebhookWorkerEnabled:true});
  assert(commercial.productionMerchantRuntime());
  const adapter=createRazorpayCredentialAdapter({merchantRef:"qa",credentialRef:"v1",keyId:"rzp_live_fixture",keySecret:id()});
  const receipt=id();
  await assert.rejects(adapter.createLiveRefund("pay_A",100,receipt,{mode:"LIVE",request_id:receipt}),/refused/);
  assert.equal(global.fetch.mock.calls.length,0);
});

test("refund type, stale amounts, sub-rupee remainders and mismatched orders",()=>{
  const {authorizeAmount}=require("../payments/owner-review");
  const order={order_id:42,expected_amount_minor:3150};
  const input={orderId:"42",refundedMinor:300,amountMinor:100,refundType:"partial"};
  authorizeAmount(order,input,300);
  authorizeAmount(order,{...input,amountMinor:2850,refundType:"full"},300);
  for(const patch of [{orderId:"43"},{amountMinor:99},{amountMinor:2850},{amountMinor:2820},
    {amountMinor:100.1},{refundType:"full"},{refundedMinor:0}])
    assert.throws(()=>authorizeAmount(order,{...input,...patch},300));
});

// Isolated localhost PostgreSQL only. Exercise both shipped RLS migrations
// and the real provider adapter with all fetch calls intercepted in-process.
test("owner refund API with committed reservations, strict merchant scope and simulated LIVE provider",
 {skip:!process.env.CASHIER_PG_PASSWORD},async t=>{
  const cfg={host:"127.0.0.1",port:57419,user:"postgres",database:"postgres",ssl:false,password:process.env.CASHIER_PG_PASSWORD};
  const admin=new Pool(cfg),database="fixture_"+id().replaceAll("-","");
  await admin.query("create database "+database);
  const pool=new Pool({...cfg,database});
  t.after(async()=>{await pool.end();await admin.query("drop database "+database);await admin.end();});
  for(const role of ["anon","authenticated","service_role","app_tenant_runtime"])
    if(!(await pool.query("select from pg_roles where rolname=$1",[role])).rowCount)await pool.query("create role "+role);
  const tenantId=id(),intentId=id(),account=id();
  const cols="tenant_id uuid,property_id bigint,hotel_slug text";
  await pool.query(`
    create table payment_intents(${cols}, id uuid, business_order_id text,operation text,provider text,status text,
      gateway_account_id uuid,merchant_ref text,credential_ref text,provider_order_id text,provider_payment_id text,
      expected_amount_minor bigint,currency text,created_at timestamptz,requires_reconciliation bool,version int,
      provider_status text,last_error_code text,paid_at timestamptz,unique(tenant_id,property_id,id));
    create table orders(${cols},id bigint,status text,gateway_status text,billing_status text,kitchen_status text,payment_status text,
      gateway_payment_id text,payment_verified_at timestamptz,gateway_order_id text,payment_amount numeric,payment_currency text,
      gateway_transfer_id text,gateway_settlement_status text);
    create table hotel_staff_access(${cols},id bigint,role text,is_active boolean,pin_hash text);
    create table food_test_checkout_closures(intent_id uuid,tenant_id uuid,property_id bigint,closed_at timestamptz);
    create table merchant as select 'razorpay'::text provider,'PER_PROPERTY'::text resolution_mode,true configured,
      '${account}'::uuid gateway_account_id,'LIVE'::text mode,'ACTIVE'::text account_status,'qa'::text merchant_ref,
      'v1'::text credential_ref,'rzp_live_fixture'::text key_id,true secret_configured,true webhook_configured,'qa'::text webhook_ref;
    create function task5_get_property_gateway_status() returns setof merchant language sql as 'select * from merchant';
    grant select on all tables in schema public to app_tenant_runtime;
    grant update(version) on payment_intents to app_tenant_runtime;
    insert into payment_intents values ('${tenantId}',7,'qa', '${intentId}','42','FOOD_ORDER_PAYMENT','razorpay','PAID',
      '${account}','qa','v1','order_A','pay_A',3150,'INR',now(),false,1,'captured',null,now());
    insert into orders values ('${tenantId}',7,'qa',42,'delivered','captured','billed','served','paid',
      'pay_A',now(),'order_A',31.50,'INR',null,null);`);
  await pool.query("insert into hotel_staff_access values ($1,7,'qa',5,'owner',true,$2)",[tenantId,bcrypt.hashSync("683159",4)]);
  for(const name of ["20261219044823_property_refund_review","20261219060400_bound_refund_mode","20261231095428_food_refund_refusal"])
    await pool.query("begin;"+fs.readFileSync(__dirname+"/../supabase/migrations/"+name+".sql","utf8")+";commit;");
  const transaction=async(s,fn)=>{
    const c=await pool.connect();
    try{
      await c.query("begin; set local role app_tenant_runtime");
      await c.query("select set_config('app.tenant_id',$1,true),set_config('app.property_id',$2,true)",[s.tenantId,s.propertyId]);
      const value=await fn(c);
      await c.query("commit");return value;
    }catch(error){await c.query("rollback");throw error;}finally{c.release();}
  };
  Object.assign(env,{isProduction:true,authSessionIssuanceEnabled:true,authRbacEnforcementEnabled:true,
    authRefreshCookieSecure:true,perHotelPaymentGatewayEnabled:true,perHotelPaymentGatewayRequireExplicitPolicy:true,
    paymentGatewayEnabled:true,paymentWebhookWorkerEnabled:true});
  const original=resolver.resolvePaymentGateway;
  let allowed=true,wrongMerchant=false,lose=false,reject=false,lag=false,mode="LIVE",decline=false;
  t.mock.method(commercial,"currentRelease",async()=>allowed);
  t.mock.method(tenant,"withTenantTransaction",transaction);
  t.mock.method(resolver,"resolvePaymentGateway",opts=>original({...opts,repository:{
    resolveBoundCredential:async()=>({...await commercial.status(pool),key_secret:"fixture",merchant_ref:wrongMerchant?"other":"qa"})
  }}));
  const remote=[],posts=[];
  t.mock.method(global,"fetch",async(url,init)=>{
    const total=remote.reduce((n,r)=>n+(r.status==="processed"?r.amount:0),0);
    assert(url.startsWith("https://api.razorpay.com/v1/payments/pay_A"));
    if(init.method==="GET" && url.endsWith("refunds?count=100"))return Response.json({items:remote});
    if(init.method==="GET" && url.endsWith("/pay_A"))return Response.json({id:"pay_A",order_id:"order_A",
      captured:true,amount:3150,currency:"INR",status:total===3150?"refunded":"captured",amount_refunded:lag && total===3150?200:total});
    assert.equal(init.method,"POST");assert(url.endsWith("/refund"));assert.equal(init.redirect,"error");
    const body=JSON.parse(init.body);
    assert.equal(init.headers["X-Refund-Idempotency"],body.receipt);
    const row=(await pool.query("select * from food_payment_refunds where request_id=$1",[body.receipt])).rows[0];
    assert.equal(row.status,"unknown");assert.equal(row.mode,mode);assert.equal(Number(row.amount_minor),body.amount);
    posts.push(body);
    if(decline)return Response.json({error:decline},{status:400});
    const result={id:"rfnd_"+posts.length,payment_id:"pay_A",currency:"INR",status:reject?"failed":"processed",
      amount:body.amount,receipt:body.receipt};
    remote.push(result);
    if(lose)throw Error("simulated lost response");
    return Response.json(result);
  });
  const routes={};
  delete require.cache[require.resolve("../payments/owner-review")];
  const {registerReview}=require("../payments/owner-review");
  registerReview({get(){},post(path,...handlers){routes[path]=handlers.at(-1);}},async()=>({
    mode,status:"ACTIVE",resolutionMode:"PER_PROPERTY",liveRefundAllowed:allowed,
    perHotelFeatureEnabled:true,webhookConfigured:true,configured:true,secretConfigured:true,
    accountId:account,merchantRef:"qa",credentialRef:"v1"
  }));
  const submit=async(patch={},role="owner",propertyId="7",path="/refund")=>{
    const body=path==="/refund"?{intentId,requestId:id(),amountMinor:100,refundedMinor:0,reason:"customer_request",
      orderId:"42",refundType:"partial",currentPin:"683159",...(mode==="TEST"?{confirmTest:true}:{confirmLive:true}),...patch}:{intentId};
    const req={body,authPrincipal:{role,principal_type:"hotel_staff",tenant_id:tenantId,property_id:propertyId,
      hotel_slug:"qa",principal_id:"5"},staffRole:role,staffHotelSlug:"qa",staffPlan:{allowed:true},authSession:{session_id:id()}};
    attachTenantRequestContext(req,{tenantId,propertyId,propertySlug:"qa",source:"staff"});
    const res={code:200,set(){},status(n){this.code=n;return this;},json(data){this.body=data;}};
    await routes[path](req,res);
    assert(!body.currentPin);
    return res;
  };
  const initial=await pool.query("select * from orders");
  await t.test("only signed and processed capture evidence can supply a fee for this page and merchant",async()=>{
    const {captureFees}=require("../payments/gateway-evidence");
    const scope={tenantId,propertyId:"7",propertySlug:"qa"},gateway={accountId:account,merchantRef:"qa",credentialRef:"v1"};
    const read=(changes={},list=[intentId])=>captureFees(pool,scope,{...gateway,...changes},list);
    await pool.query(`create table payment_webhook_inbox(payment_intent_id uuid,tenant_id uuid,property_id bigint,
      gateway_account_id uuid,merchant_ref text,provider text,status text,webhook_secret_ref text,event_type text,payload jsonb)`);
    const capture={id:"pay_A",order_id:"order_A",currency:"INR",amount:3150,captured:true,fee:75,tax:12};
    const add=async patch=>pool.query(`insert into payment_webhook_inbox values
      ($1,$2,7,$3,'qa','razorpay','PROCESSED','fixture','payment.captured',$4)`,
      [intentId,tenantId,account,{payload:{payment:{entity:{...capture,...patch}}}}]);
    for(const change of [{id:"pay_B"},{order_id:"order_B"},{currency:"USD"},{amount:3000},{captured:false}])await add(change);
    assert.equal((await read()).size,0);
    await add({});
    assert.equal((await read()).get(intentId),75);
    assert.equal((await read({accountId:id()})).size,0);
    assert.equal((await read({credentialRef:"replaced"})).size,0);
    assert.equal((await read({},[id()])).size,0);
    await pool.query("update payment_webhook_inbox set webhook_secret_ref=null");
    assert.equal((await read()).size,0);
    await add({});await add({fee:52});
    assert.equal((await read()).size,0);
  });
  await t.test("blocked submissions make no provider call",async()=>{
    for(const role of ["manager","kitchen","cashier","waiter","receptionist"])assert.equal((await submit({},role)).code,403);
    assert.equal((await submit({},"owner","8")).code,404);
    assert.equal((await submit({currentPin:"123456"})).code,403);
    for(const patch of [{confirmTest:true},{confirmLive:false},{orderId:undefined},{refundType:undefined},{propertyId:7}])
      assert.equal((await submit(patch)).code,400);
    allowed=false;assert.equal((await submit()).code,409);allowed=true;
    wrongMerchant=true;assert.equal((await submit()).code,503);wrongMerchant=false;
    await pool.query("update payment_intents set requires_reconciliation=true");
    assert.equal((await submit()).code,409);
    await pool.query("update payment_intents set requires_reconciliation=false");
    assert.equal(global.fetch.mock.calls.length,0);
  });
  await t.test("concurrent partial submissions have a single effect, an old balance cannot be replayed",async()=>{
    const responses=await Promise.all([submit(),submit()]);
    assert.deepEqual(responses.map(r=>r.code).sort(),[200,409]);
    assert.equal(posts.length,1);
    assert.equal((await submit()).code,409);
    assert.equal(posts.length,1);
    assert.equal(await transaction({tenantId,propertyId:"8"},async c=>(await c.query("select * from food_payment_refunds")).rowCount),0);
  });
  const check=()=>submit({},"owner","7","/reconcile");
  await t.test("lost response locks retries until status verifies it and a failed refund does not reduce the balance",async()=>{
    lose=true;
    assert.match((await submit({refundedMinor:100})).body.message,/unconfirmed/);
    lose=false;
    assert.equal((await submit({resumeTest:true,refundedMinor:100})).code,400);
    assert.equal((await submit({refundedMinor:100})).code,409);
    assert.equal(posts.length,2);
    assert.match((await check()).body.message,/processed/);
    reject=true;
    assert.match((await submit({refundedMinor:200})).body.message,/failed/);
    reject=false;
  });
  await t.test("full balance after partials waits for matching provider totals and preserves the original order",async()=>{
    const full={amountMinor:2950,refundType:"full",refundedMinor:200};
    remote.push({id:"rfnd_extra",status:"pending"});
    assert.equal((await submit(full)).code,409);
    assert.equal(posts.length,3);
    remote.pop();
    lag=true;
    assert.match((await submit(full)).body.message,/unconfirmed/);
    assert.equal((await submit(full)).code,409);
    lag=false;
    assert.match((await check()).body.message,/processed/);
    assert.equal((await submit(full)).code,409);
    assert.equal(posts.length,4);
    assert.deepEqual((await pool.query("select * from orders")).rows,initial.rows);
    assert.equal((await pool.query("select sum(amount_minor) amount from food_payment_refunds where status='processed'")).rows[0].amount,"3150");
  });
  await t.test("an absent TEST receipt can only resume the identical owner request after a fresh balance check",async()=>{
    await pool.query("truncate food_payment_refunds; update merchant set mode='TEST',key_id='rzp_test_fixture'");
    mode="TEST";remote.length=0;posts.length=0;decline={code:"BAD_REQUEST_ERROR",description:"Duplicate payment receipt for pay_confidential9123456789"};
    const requestId=id();
    const first=await submit({requestId});
    assert.match(first.body.message,/unconfirmed.*HTTP 400/);
    assert.match(first.body.message,/duplicate payment receipt/);
    assert.doesNotMatch(first.body.message,/confidential|9123456789/);
    const resume={requestId,resumeTest:true};
    assert.equal((await submit(resume)).code,409);
    await pool.query("update food_payment_refunds set created_at=now()-interval '5 minutes'");
    assert.equal((await check()).body.resumeTest.requestId,requestId);
    for(const patch of [{amountMinor:101},{reason:"duplicate"},{requestId:id()}])
      assert.equal((await submit({...resume,...patch})).code,409);
    assert.equal(posts.length,1);
    decline=false;
    assert.match((await submit(resume)).body.message,/processed/);
    assert.deepEqual(posts[0],posts[1]);
    assert.equal((await submit(resume)).code,409);
    assert.equal((await pool.query("select * from food_payment_refunds")).rowCount,1);
    assert.equal(posts.length,2);
  });
  await t.test("only definite refusal with unchanged remote evidence releases the balance without a fake provider ID",async()=>{
    decline={code:"BAD_REQUEST_ERROR",description:"Insufficient balance for pay_confidential"};
    const requestId=id();
    const refusal=await submit({requestId,refundedMinor:100});
    assert.match(refusal.body.message,/declined.*available balance/);
    assert.doesNotMatch(refusal.body.message,/confidential/);
    const {rows:[row]}=await pool.query("select * from food_payment_refunds where request_id=$1",[requestId]);
    assert.equal(row.status,"failed");assert.equal(row.refusal_code,"balance");
    assert.equal(row.provider_refund_id,null);
    assert.equal((await submit({requestId,refundedMinor:100,fundsChecked:true})).code,409);
    decline=false;
    const sent=posts.length;
    assert.equal((await submit({refundedMinor:100})).code,409);
    assert.equal((await submit({refundedMinor:100,availableBalance:9000})).code,400);
    assert.equal((await submit({refundedMinor:100,fundsChecked:false})).code,400);
    assert.equal(posts.length,sent);
    assert.match((await submit({refundedMinor:100,fundsChecked:true})).body.message,/processed/);
  });
  await t.test("TEST invalid request on full balance requires fresh funds confirmation and a unique receipt",async()=>{
    const full={refundedMinor:200,refundType:"full",amountMinor:2950};
    decline={code:"BAD_REQUEST_ERROR",description:"Invalid request"};
    const error=await submit(full);
    assert.match(error.body.message,/declined.*Online available balance/);
    const prior=posts.at(-1).receipt;
    decline=false;
    assert.equal((await submit(full)).code,409);
    assert.equal((await submit({...full,fundsChecked:true,requestId:prior})).code,409);
    assert.match((await submit({...full,fundsChecked:true})).body.message,/processed/);
    assert.notEqual(posts.at(-1).receipt,prior);
    assert.equal((await submit({...full,fundsChecked:true})).code,409);
    assert.equal((await pool.query("select sum(amount_minor) amount from food_payment_refunds where status='processed'")).rows[0].amount,"3150");
  });
});
