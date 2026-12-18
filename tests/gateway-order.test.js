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
      payments.indexOf("async function markLinkedOrderPaidFromVerifiedGateway(")),ctx);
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
