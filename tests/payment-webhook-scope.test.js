"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { WebhookInboxStore } = require("../payments/webhook-inbox-store");

const event = {
  tenantId: "scoped-tenant", propertyId: 17, provider: "razorpay", merchantRef: "merchant",
  gatewayAccountId: "account", webhookSecretRef: "version", providerEventId: "evt-one",
  eventType: "payment.captured", payloadDigest: "a".repeat(64),
  payload: { tenantId: "ignored", propertyId: 89, status: "PROCESSED", merchant_ref: "untrusted" }
};

test("signed property events enter with resolver scope only, never payload scope", async () => {
  const store = new WebhookInboxStore({
    async rpc(name, args) {
      assert.equal(name, "enqueue_property_payment_webhook");
      assert.equal(args.p_tenant_id, event.tenantId);
      assert.equal(args.p_property_id, event.propertyId);
      assert.equal(args.p_event.merchant_ref, event.merchantRef);
      assert.equal(args.p_event.gateway_account_id, event.gatewayAccountId);
      assert.equal(args.p_event.webhook_secret_ref, event.webhookSecretRef);
      assert.equal(args.p_event.status, "RECEIVED");
      assert.equal(args.p_event.payload, event.payload);
      assert.equal(args.p_event.tenant_id, undefined);
      assert.equal(args.p_event.payment_intent_id, undefined);
      return {data: {id: "record", status: "RECEIVED"}};
    }
  });
  assert.deepEqual(await store.enqueue(event), {event:{id:"record",status:"RECEIVED"},duplicate:false});
});

test("property intake never falls back to an unscoped insert", async () => {
  const store = new WebhookInboxStore({rpc:async()=>({error:{code:"23514"}})});
  for (const change of [{tenantId:null}, {propertyId:0}, {propertyId:"17"}, {webhookSecretRef:null}]) {
    await assert.rejects(store.enqueue({...event,...change}), {code:"PROPERTY_WEBHOOK_SCOPE_REQUIRED"});
  }
  await assert.rejects(store.enqueue(event), {code:"23514"});
});

test("duplicate delivery uses the same account and digest, even after key rotation", async () => {
  const filter = {};
  let existing = {id:"record",status:"PROCESSED",payload_digest:event.payloadDigest};
  const store = new WebhookInboxStore({
    rpc: async () => ({error:{code:"23505"}}),
    from: () => ({
      select(){return this;}, eq(k,v){filter[k]=v;return this;},
      async maybeSingle(){return {data:existing};}
    })
  });
  assert.equal((await store.enqueue({...event, webhookSecretRef:"next-version"})).duplicate,true);
  assert.deepEqual(filter,{provider:"razorpay",merchant_ref:"merchant",provider_event_id:"evt-one",gateway_account_id:"account"});
  await assert.rejects(store.enqueue({...event,payloadDigest:"other"}),{code:"WEBHOOK_EVENT_PAYLOAD_CONFLICT"});
  existing=null;
  await assert.rejects(store.enqueue(event),{code:"23505"});
});

test("legacy global webhook keeps the existing insert and never uses property RPC",async()=>{
  const store=new WebhookInboxStore({from:()=>({
    insert([row]){assert.equal(row.gateway_account_id,null);return this;},
    select(){return this;},async single(){return {data:{id:"legacy"}};}
  })});
  const result=await store.enqueue({...event,gatewayAccountId:null,webhookSecretRef:null});
  assert.equal(result.event.id,"legacy");
});
