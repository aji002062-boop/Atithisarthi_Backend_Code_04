"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const crypto=require("node:crypto");
process.env.NODE_ENV="test";
process.env.SUPABASE_URL="https://fixture.invalid";
process.env.SUPABASE_SERVICE_ROLE_KEY=crypto.randomUUID();
process.env.JWT_SECRET=crypto.randomUUID();
const {eligible,verificationIssue,summarize}=require("../payments/legacy-paid-retry");
const verify=async(r,a)=>(await verificationIssue(r,a))===null;
const {receiptStatus,gatewayControlsOrder,foodSalesRows}=require("../utils/gateway-order");
const {isCountableTrendOrder}=require("../utils/staff-order-trend");
const row=Object.freeze({
  id:"100",status:"payment_failed",payment_status:"paid",payment_gateway:"razorpay",gateway_status:"paid",
  created_at:"2026-01-01T11:20:00Z",failed_at:"2026-01-01T11:21:00Z",paid_at:"2026-01-01T11:22:00Z",
  payment_verified_at:"2026-01-01T11:22:00Z",payment_amount:"231.00",payment_currency:"INR",total:"231",
  quoted:"23100",linked:false,order_source:"website",original_key:"rzp_test_original",failed_payment:"pay_failed",
  gateway_order_id:"order_qa",gateway_payment_id:"pay_paid",gateway_signature:"a".repeat(64)
});
const captured={id:"pay_paid",order_id:"order_qa",currency:"INR",amount:23100,captured:true,status:"captured",amount_refunded:0};
const failed={...captured,id:"pay_failed",status:"failed",captured:false};
const adapter=(list=[captured,failed],raw=captured)=>({
  provider:"razorpay",publicKeyId:"rzp_test_rotated",
  getOrderPayments:async id=>{assert.equal(id,row.gateway_order_id);return list;},
  getPaymentStatus:async id=>{assert.equal(id,row.gateway_payment_id);return {raw};}
});
test("read model counts one verified receipt and retains the kitchen and billing lock",()=>{
  assert.equal(receiptStatus(row),"paid_history");
  assert.equal(row.status,"payment_failed");
  assert.equal(gatewayControlsOrder(row),true);
  assert.equal(gatewayControlsOrder({status:receiptStatus(row)}),true);
  const unpaid={...row,payment_status:"unpaid",payment_verified_at:null};
  assert.equal(receiptStatus(unpaid),"payment_failed");
  assert.deepEqual(foodSalesRows([unpaid,row]),[row]);
  assert.equal(isCountableTrendOrder(row),true);
  assert.equal(isCountableTrendOrder(unpaid),false);
});
test("only a well-formed earlier TEST decline and later verified receipt can enter review",()=>{
  assert.equal(eligible(row),true);
  for(const patch of [{original_key:"rzp_live_qa"},{payment_currency:"USD"},{payment_amount:230},{linked:true},
    {failed_payment:row.gateway_payment_id},{failed_at:row.paid_at},{gateway_signature:null},{gateway_transfer_id:"transfer"},
    {total:230},{quoted:"100"},{gateway_status:"failed"},{payment_verified_at:null},{order_source:"staff"}]){
    const bad={...row,...patch};
    assert.ok(!eligible(bad));
    assert.deepEqual(summarize([bad]).conflicts,[row.id]);
  }
});
test("both Razorpay attempts and the separate captured payment lookup must agree",async()=>{
  assert.ok(await verify(row,adapter()));
  assert.ok(!await verify(row,{...adapter(),publicKeyId:"rzp_live_other"}));
  assert.ok(!await verify(row,{...adapter(),publicKeyId:row.original_key,verifyCheckoutEvidence:()=>false}));
  assert.ok(!await verify(row,adapter([failed,captured,captured])));
  assert.ok(!await verify(row,adapter([captured])));
  assert.ok(!await verify(row,adapter([{...failed,id:"pay_other"},captured])));
  for(const patch of [{id:"pay_other"},{amount:1},{order_id:"order_other"},{status:"authorized"},
    {currency:"USD"},{captured:false},{amount_refunded:100},{refund_status:"partial"}]){
    assert.ok(!await verify(row,adapter([failed,{...captured,...patch}])));
    assert.ok(!await verify(row,adapter(undefined,{...captured,...patch})));
  }
});
test("owner review distinguishes recorded payment from provider recheck and omits raw evidence",()=>{
  const result=summarize([row]);
  assert.deepEqual(result.conflicts,[]);
  assert.deepEqual(result.legacyRetries,[{order:"100",amountMinor:23100,failedAt:row.failed_at,paidAt:row.payment_verified_at}]);
  assert.doesNotMatch(JSON.stringify(result),/pay_paid|pay_failed|order_qa|rzp_test|signature|confirmedAt/);
});
test("unavailable merchant history stays unverified with no raw diagnostic or account identifier",async()=>{
  for(const status of [400,404,403,503]){
    const issue=await verificationIssue(row,{...adapter(),getOrderPayments:async()=>{
      throw Object.assign(new Error("private merchant information"),{providerStatus:status});
    }});
    assert.match(issue,/TEST account|unavailable/);
    assert.doesNotMatch(issue,/private merchant information|pay_paid|order_qa/);
  }
  assert.match(await verificationIssue(row,adapter([])),/no payment attempts/);
  assert.match(await verificationIssue(row,adapter([captured])),/both recorded attempts/);
});
