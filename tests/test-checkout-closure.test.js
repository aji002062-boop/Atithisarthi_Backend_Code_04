"use strict";
require("./fixtures/isolated-env.cjs");
const test=require("node:test");
const assert=require("node:assert/strict");
const {randomUUID}=require("node:crypto");
const {createRazorpayCredentialAdapter}=require("../utils/payment-gateway");
const {PaymentIntentStore}=require("../payments/payment-intent-store");
const i={id:randomUUID(),tenant_id:randomUUID(),property_id:7,status:"PENDING",provider_order_id:"order_123",
  gateway_account_id:randomUUID(),merchant_ref:"fixture",credential_ref:"test1",expected_amount_minor:12600,currency:"INR"};
const adapter=mode=>createRazorpayCredentialAdapter({keyId:"rzp_"+mode+"_fixture",keySecret:randomUUID(),
  merchantRef:i.merchant_ref,credentialRef:i.credential_ref,apiBaseUrl:"https://fixture.invalid/v1"});
test("TEST closure verifies the original order AND a strictly empty attempt collection using GET only",async t=>{
  const a=adapter("test");
  const order={entity:"order",id:i.provider_order_id,amount:12600,amount_paid:0,currency:"INR",status:"created",attempts:0};
  const empty={entity:"collection",count:0,items:[]};
  let record=order,attempts=empty,calls=0;
  t.mock.method(global,"fetch",async (url,opt)=>{
    calls++;assert.equal(opt.method,"GET");assert.equal(opt.redirect,"error");
    assert.match(url,/^https:\/\/fixture\.invalid\/v1\/orders\/order_123(\/payments)?$/);
    return Response.json(url.endsWith("/payments")?attempts:record);
  });
  await assert.rejects(adapter("live").verifyUnattemptedTestOrder(i));
  for(const change of [{status:"PAID"},{merchant_ref:"other"},{credential_ref:"other"}])
    await assert.rejects(a.verifyUnattemptedTestOrder({...i,...change}));
  assert.equal(calls,0);
  assert.equal((await a.verifyUnattemptedTestOrder(i)).paymentCount,0);
  assert.equal(calls,2);
  for(const change of [{status:"paid"},{status:"attempted"},{attempts:1},{amount_paid:1},{id:"order_wrong"},{amount:1},{currency:"USD"},{amount_paid:null}]) {
    record={...order,...change};
    await assert.rejects(a.verifyUnattemptedTestOrder(i));
  }
  record=order;
  for(attempts of [{},null,{...empty,count:1},{...empty,items:[{status:"failed"}]},{...empty,items:null},{...empty,count:"0"}])
    await assert.rejects(a.verifyUnattemptedTestOrder(i));
});
test("replaying an unpaid closed TEST checkout fails closed under its tenant scope",async()=>{
  let rows=[{}],calls=0;
  const store=new PaymentIntentStore(null,{tenantTransactionRunner:async(scope,work,opts)=>{
    assert.equal(scope.tenantId,i.tenant_id);assert.equal(scope.propertyId,i.property_id);assert.equal(opts.readOnly,true);
    return work({query:async(sql,values)=>{
      calls++;assert.deepEqual(values,[i.tenant_id,i.property_id,i.id]);assert.match(sql,/food_test_checkout_closures/);
      return {rows};
    }});
  }});
  await assert.rejects(store.assertCheckoutOpen(i),{code:"TEST_CHECKOUT_CLOSED"});
  rows=[];await store.assertCheckoutOpen(i);
  await store.assertCheckoutOpen({...i,status:"PAID"});
  assert.equal(calls,2);
});
