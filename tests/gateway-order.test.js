"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { appliedOrderTotals, gatewayControlsOrder, foodSalesRows } = require("../utils/gateway-order");
const { buildTotals, getFoodOrderBill } = require("../utils/food-order-bill");
const { activeKitchenSql, scopedOrdersSql } = require("../utils/staff-order-projection");

const staff = fs.readFileSync(require.resolve("../routes/staff"), "utf8");
const payments = fs.readFileSync(require.resolve("../routes/payments"), "utf8");
const quote = Object.freeze({ subtotal:30, gst:1.5, gstPrecision:2, normalTotal:31.5,
  gatewayAmount:31.5, total:31.5, gpayFinalTotal:30.5, gpayDiscount:1, upiDiscountPercent:3 });

test("Razorpay snapshots, bills and sales use the gateway price, preserving an actually applied UPI discount", () => {
  const ctx = { appliedOrderTotals };
  vm.runInNewContext(payments.slice(payments.indexOf("function buildPendingGatewayOrderTotals("),
    payments.indexOf("function getSafePaymentMetadata(")), ctx);
  for (const [amount, discount] of [[31.5, false], [30.5, true]]) {
    const totals = ctx.buildPendingGatewayOrderTotals({ ...quote, gatewayAmount:amount });
    assert.equal(totals.total, amount);
    assert.equal("gpayDiscount" in totals, discount);
    assert.equal(totals.gst, 1.5);
    assert.equal(totals.gstPrecision, 2);
    const bill = buildTotals({ totals, payment_status:"paid", payment_amount:amount });
    assert.equal(bill.grandTotal, amount);
    assert.equal(bill.paid, amount);
    assert.equal(bill.balance, 0);
  }
  const [historical] = foodSalesRows([{status:"new", payment_status:"paid", totals:quote}]);
  assert.equal(historical.totals.gpayFinalTotal, undefined);
  assert.equal(historical.totals.total, 31.5);
  assert.equal(quote.gpayFinalTotal,30.5);
  const offline = {total:30.5,gpayFinalTotal:30.5,gpayDiscount:1};
  assert.equal(appliedOrderTotals(offline),offline);
});

const legacyCod=Object.freeze({
  status:"new",payment_method:"COD",payment_status:null,billing_status:null,
  paid_at:null,billed_at:null,bill_number:null,payment_amount:null,payment_verified_at:null,
  payment_gateway:null,gateway_order_id:null,gateway_payment_id:null,financial_snapshot_version:null,
  items:[{price:50,qty:2}],totals:Object.freeze({subtotal:100,gst:5,normalTotal:105,gpayDiscount:10,gpayFinalTotal:95})
});

test("COD removes only a proven unused quote in the read model",()=>{
  const [sale]=foodSalesRows([legacyCod]);
  assert.deepEqual(sale.totals,{subtotal:100,gst:5,normalTotal:105,total:105});
  assert.equal(sale.payment_status,null);
  assert.equal(legacyCod.totals.gpayFinalTotal,95);
  assert.equal(buildTotals(sale).grandTotal,105);
  assert.equal(buildTotals(sale).paid,0);
  assert.equal(buildTotals(sale).balance,105);
  assert.equal(appliedOrderTotals(sale.totals,sale),sale.totals);
});
test("never reprice paid, issued, UPI, gateway, incomplete or inconsistent rows",()=>{
  for(const changes of [
    {payment_method:"UPI"},{payment_method:null},{payment_status:"paid"},{payment_status:"refunded"},
    {payment_status:"unpaid"},{payment_status:"customer_confirmed"},{paid_at:"recorded"},
    {gateway_order_id:"recorded"},{gateway_payment_id:"recorded"},{payment_gateway:"razorpay"},
    {payment_verified_at:"recorded"},{payment_amount:95},{bill_number:"original"},
    {billing_status:"billed"},{billed_at:"recorded"},{financial_snapshot_version:1},
    {billing_status:undefined},{status:"cancelled"},{room_service_charge_to_room:true},{items:[]},{items:[{qty:1,price:50}]},
    ...[{total:95},{final:95},{discount:10},{gpayFinalTotal:94},{subtotal:101},{gst:4},
      {gpayDiscount:0},{gpayDiscount:-1},{normalTotal:"105"},{gst:NaN}].map(t=>({totals:{...legacyCod.totals,...t}}))
  ]){
    const raw={...legacyCod,...changes};
    assert.equal(foodSalesRows([raw])[0],raw);
  }
});
test("both report readers and staff history select the lifecycle evidence for COD",async()=>{
  const rows=[legacyCod,{...legacyCod,payment_method:"UPI"},{...legacyCod,billed_at:"recorded"}];
  const pick=fields=>rows.map(r=>Object.fromEntries(fields.split(",").map(k=>[k.trim(),r[k.trim()]])));
  const db={from(){return {select(fields){this.data=pick(fields);return this},eq(){return this},order(){return this},range(){return this}}}};
  const ctx={supabase:db,foodSalesRows,STAFF_REPORT_BATCH_SIZE:10,STAFF_BUSINESS_REPORT_MAX_ORDERS:100};
  vm.runInNewContext(staff.slice(staff.indexOf("async function fetchStaffOrdersForReports("),
    staff.indexOf("function buildStaffOperationalReports(")),ctx);
  const daily=await ctx.fetchStaffOrdersForReports({hotelSlug:"fixture"});
  const business=await ctx.fetchStaffOrdersForBusinessReport({hotelSlug:"fixture"});
  const history=foodSalesRows(pick(require("../utils/staff-order-projection").STAFF_ORDER_LIST_FIELDS));
  for(const result of [daily,business.orders,history]){
    assert.deepEqual(Array.from(result,r=>buildTotals(r).grandTotal),[105,95,95]);
  }
});

test("unissued preview uses the COD price but an existing invoice remains authoritative",async()=>{
  const order={...legacyCod,id:1,hotel_slug:"sample",created_at:"2025-01-01T00:00:00Z"};
  let snapshot=null;
  const db={from(table){return {select(){return this},eq(){return this},order(){return this},
    async maybeSingle(){return {data:table==="orders"?order:table==="food_order_bill_snapshots"?snapshot:null}}}}};
  const read=()=>getFoodOrderBill({supabaseClient:db,hotelSlug:"sample",orderId:1,issueFinal:false});
  const preview=await read();
  assert.equal(preview.bill.provisional,true);
  assert.equal(preview.bill.totals.grandTotal,105);
  assert.equal(preview.bill.totals.balance,105);
  assert.equal(preview.bill.payments.length,0);
  snapshot={id:2,snapshot_json:{invoiceNumber:"LOCKED",totals:{grandTotal:95,upiDiscount:10}}};
  const prior=JSON.stringify(snapshot);
  const issued=await read();
  assert.equal(issued.snapshot,true);
  assert.equal(issued.bill.totals.grandTotal,95);
  assert.equal(issued.bill.invoiceNumber,"LOCKED");
  assert.equal(JSON.stringify(snapshot),prior);
  assert.equal(order.totals.gpayFinalTotal,95);
});

test("ordinary unpaid POS orders remain actionable and gateway exceptions do not create KOT tickets", () => {
  const ctx = { gatewayControlsOrder, buildStaffKdsOrderResponse: order => order };
  vm.runInNewContext(staff.slice(staff.indexOf("function buildStaffKdsRoundTickets("),
    staff.indexOf("function getStaffKdsStatusCounts(")), ctx);
  for (const status of ["payment_pending","payment_failed"]) {
    assert.equal(ctx.buildStaffKdsRoundTickets({status, _orderRounds:[{}]}).length,0);
  }
  for (const payment_status of ["paid","unpaid"]) {
    assert.equal(ctx.buildStaffKdsRoundTickets({status:"new", payment_status}).length,1);
  }
  for (const query of [activeKitchenSql(),scopedOrdersSql({kitchen:true})]) {
    assert.match(query,/status NOT IN \('payment_pending', 'payment_failed'\)[\s\S]*LIMIT/);
  }
  assert.doesNotMatch(scopedOrdersSql({kitchen:false}),/payment_pending/);
});

test("daily and business reports ignore unpaid gateway drafts and retain verified historical receipts", async () => {
  const rows = [{status:"new",payment_status:"unpaid"}, {status:"new",payment_status:"paid",totals:quote},
    {status:"payment_pending",payment_status:"unpaid"}, {status:"payment_failed",payment_status:"unpaid"},
    {status:"payment_failed",payment_status:"paid",payment_verified_at:"2026-10-14"}];
  const query = {select(fields){assert.match(fields,/payment_verified_at/);return this},
    eq(){return this}, order(){return this},range(){return {data:rows}}};
  const ctx = {supabase:{from:()=>query}, foodSalesRows,STAFF_REPORT_BATCH_SIZE:50,STAFF_BUSINESS_REPORT_MAX_ORDERS:100};
  vm.runInNewContext(staff.slice(staff.indexOf("async function fetchStaffOrdersForReports("),
    staff.indexOf("function buildStaffOperationalReports(")),ctx);
  const daily=await ctx.fetchStaffOrdersForReports({hotelSlug:"fixture"});
  const business=await ctx.fetchStaffOrdersForBusinessReport({hotelSlug:"fixture"});
  for (const result of [daily,business.orders]) {
    assert.equal(result.length,3);
    assert.equal(result[0],rows[0]);
    assert.equal(result[1].totals.gpayDiscount,undefined);
    assert.equal(result[2],rows[4]);
  }
});

test("unverified gateway orders cannot be manually billed or collected by owner or manager", async () => {
  const row={status:"payment_pending",room_service_charge_to_room:false};
  const db={from(){return this}, select(){return this},eq(){return this},maybeSingle:async()=>({data:row})};
  const ctx={gatewayControlsOrder,supabase:db};
  const start=staff.indexOf("function gatewayOrderConflict(");
  vm.runInNewContext(staff.slice(start,staff.indexOf('router.patch("/orders/:id/mark-billed"',start)),ctx);
  const res={status(n){this.code=n;return this},json(){return this.code}};
  for(const staffRole of ["owner","manager"]){
    const run=()=>ctx.requireStandaloneFoodCharge({staffRole,staffHotelSlug:"fixture",params:{id:1}},res,()=>200);
    for (const status of ["payment_pending","payment_failed"]) {
      row.status=status;
      assert.equal(await run(),409);
    }
    row.status="new";
    assert.equal(await run(),200);
    row.room_service_charge_to_room=true;
    assert.equal(await run(),staffRole==="owner"?200:403);
    row.room_service_charge_to_room=false;
  }
});

test("pending checkout has no provisional bill and cannot issue a snapshot",async()=>{
  const db={from(table){this.table=table;return this}, select(){return this},eq(){return this},
    maybeSingle(){return {data:this.table==="orders"?{status:"payment_pending",totals:quote}:null}}};
  assert.equal(await getFoodOrderBill({supabaseClient:db,hotelSlug:"fixture",orderId:1}),null);
});

test("website payment init persists a versioned snapshot before capture, including the tracking fallback", async () => {
  for (const fallback of [true,false]) {
    const writes = [];
    const db = {from(){return this}, insert(rows){writes.push(...rows); return this}, select(){return this},
      single(){return fallback && writes.length===1 ? {error:{code:"missingTracking"}} : {data:{id:1}}}};
    const ctx = {supabase:db, appliedOrderTotals, getPaymentGatewayConfig:()=>({provider:"razorpay",currency:"INR"}),
      getGatewayPaymentMethodLabel:()=>"Online Payment",getGatewayOrderContextColumns:()=>({order_source:"website"}),
      isMissingOrderTrackingColumnsError:e=>e.code==="missingTracking", getOrderTrackingColumns:()=>({tracking_token:"fixture"}),
      logger:{warn(){}},buildOrderTrackingReference:()=>null };
    vm.runInNewContext(payments.slice(payments.indexOf("function omitTrackingColumns("),payments.indexOf("function applyOrderNotYetPaidFilter(")),ctx);
    vm.runInNewContext(payments.slice(payments.indexOf("function buildPendingGatewayOrderTotals("),
      payments.indexOf("function getSafePaymentMetadata("))+payments.slice(
      payments.indexOf("async function createPendingGatewayLinkedOrder("),
      payments.indexOf("async function markLinkedOrderPaymentFailed(")),ctx);
    const result = await ctx.createPendingGatewayLinkedOrder({hotelSlug:"fixture",paymentContext:{
      hotel:{},items:[{price:30,qty:1,lineTotal:30}],totals:quote},orderDraft:{},gatewayOrder:{amount:31.5,amountMinor:3150}});
    assert.equal(result.created,true);
    assert.equal(writes.length,fallback?2:1);
    for (const row of writes) {
      assert.equal(row.financial_snapshot_version,1);
      assert.equal(row.totals.total,31.5);
      assert.equal(row.status,"payment_pending");
      assert.equal(row.payment_amount,31.5);
      assert.equal(row.payment_status,"unpaid");
    }
  }
});

test("disabled Route is not presented as a pending transfer, real transfer evidence survives",()=>{
  const ctx = {getSafeJsonRecord:o=>o||{}};
  vm.runInNewContext(staff.slice(staff.indexOf("function buildStaffRouteTransferResponse("),
    staff.indexOf("const { withAuthTransaction }",staff.indexOf("function buildStaffRouteTransferResponse("))),ctx);
  const order={payment_metadata:{route:{transferStatus:"global_disabled",transferRequested:false}}};
  assert.equal(Object.keys(ctx.buildStaffRouteTransferResponse(order)).length,0);
  for(const gateway_transfer_status of ["processed","failed"]) {
    const result=ctx.buildStaffRouteTransferResponse({...order,gateway_transfer_status});
    assert.equal(result.transferStatus,gateway_transfer_status);
  }
});
