"use strict";
const assert=require("node:assert/strict");
const test=require("node:test");
const fs=require("node:fs"),vm=require("node:vm");
const registers=require("../utils/business-registers");
const {reportPeriod}=registers;
const src=fs.readFileSync(require.resolve("../routes/staff"),"utf8");
const ctx={
  ...require("../utils/hotel-report-accounting"), ...require("../utils/gateway-order"),
  ...require("../utils/food-order-bill"),registers,require,Map,Date,STAFF_BUSINESS_REPORT_MAX_ORDERS:5000,STAFF_BUSINESS_REPORT_MAX_ROOM_BOOKINGS:5000,
  STAFF_BUSINESS_REPORT_CUSTOMER_LIMIT:10,STAFF_BUSINESS_REPORT_ITEM_LIMIT:10,STAFF_ITEM_REPORT_LIMIT:10,
  getOrderCreatedByStaffResponse:()=>null,getRoomBookingSourceGroup:()=> "manual",getRoomBookingSourceLabel:v=>v,
  normalizeStaffText:v=>String(v||"").trim(),normalizeStatusValue:v=>String(v||"").toLowerCase()
};
const part=(a,b)=>src.slice(src.indexOf("function "+a+"("),src.indexOf(b));
vm.runInNewContext(part("getStaffNumberValue","function createStaffOrdersSummary(")+
  part("normalizeStaffItemId","function buildStaffItemSalesReports(")+
  part("incrementStaffReportGroup","const { roomReportData }")+
  part("buildStaffRoomBusinessReport","function canStaffViewOrderFinancials("),ctx);

const period=reportPeriod({range:"custom",fromDate:"2026-04-01",toDate:"2026-04-02"},new Date(),"Asia/Kolkata");
test("India midnight, calendar dates, DST and invalid days",()=>{
  const now=new Date("2026-03-31T19:00:00Z");
  assert.equal(reportPeriod({range:"today"},now,"Asia/Kolkata").from,"2026-04-01");
  assert.equal(period.fromDate.toISOString(),"2026-03-31T18:30:00.000Z");
  assert.equal(period.toDate.toISOString(),"2026-04-02T18:30:00.000Z");
  assert.equal(reportPeriod({month:2,year:2024}).to,"2024-03-01");
  assert(!reportPeriod({range:"custom",fromDate:"2026-02-29",toDate:"2026-03-01"}).ok);
  assert(!reportPeriod({range:"custom",fromDate:"2026-03-20",toDate:"2026-03-01"}).ok);
  const spring=reportPeriod({range:"today"},new Date("2026-03-08T12:00:00Z"),"America/New_York");
  assert.equal(spring.toDate-spring.fromDate,23*3600000);
});
function food(){
  const order={id:1,hotel_name:"Sample",created_at:"2026-03-31T18:33:00Z",payment_status:"paid",status:"completed",
    items:[{id:1,name:"Rice",price:80,qty:1},{id:2,name:"Thali",itemType:"combo",price:20,qty:1}],
    totals:{grandTotal:105,cgst:2.5,sgst:2.5},bill_number:"INV-09",customer_phone:"9876543210"};
  return ctx.buildStaffBusinessReport({hotelSlug:"sample",period,orders:[
    {...order,confirmedRefund:20,order_type:"room_service",order_source:"staff"},
    {...order,id:2,payment_status:"unpaid"}, {...order,id:3,status:"cancelled"},{...order,id:4,payment_status:"refunded"}]});
}
test("net, discounts, item mix, staff and customer sales use consistent recognition",()=>{
  const f=food();
  assert.equal(f.summary.netRevenue,190);
  assert.equal(f.dailySales[0].date,"2026-04-01");
  assert.equal(f.dailySales[0].refund,125);
  assert.equal(f.dailySales[0].net,190);
  assert.equal(f.dailySales[0].paid,85);
  assert.equal(f.dailySales[0].due,105);
  assert.equal(f.dailySales[0].tax,15);
  assert.equal(f.taxSummary.find(row=>row.label==="CGST").amount,7.5);
  assert.equal(f.register[0].bill,"INV-09");
  assert.equal(f.staffPerformance[0].totalSales,190);
  assert.equal(f.customers.topCustomers[0].totalSpend,190);
  assert(!JSON.stringify(f).includes("9876543210"));
  assert.equal(f.combos.totalComboUnitsSold,2);
  assert.equal(f.summary.roomServiceRevenue,85);
});
const stay={id:11,room_id:1,guest_phone:"9999991234",booking_status:"checked_out",check_in_date:"2026-03-31",
  check_out_date:"2026-04-03",total_amount:3000,total_nights:3,advance_paid:500,tax_amount:150};
function rooms(){
  return ctx.buildStaffRoomBusinessReport({period,hotelSlug:"sample",data:{
    rooms:[{id:1,room_number:"101"},{id:2,room_number:"102"},{id:3,status:"maintenance"}],
    bookings:[stay,{...stay,id:12,booking_status:"no_show",check_in_date:"2026-04-01"},
      {...stay,id:13,booking_status:"cancelled",check_in_date:"2026-04-01"}],
    payments:[{booking_id:11,payment_status:"paid",amount:3000},{booking_id:11,payment_status:"refunded",amount:300}],
    refunds:[{booking_id:11,amount:300}], openingDepartures:[{...stay,id:10,check_out_date:"2026-04-01"}]
  }});
}
test("departures include the first morning, exclude tomorrow and do not add stay nights",()=>{
  const r=rooms();
  assert.equal(r.arrivals.length,0);assert.equal(r.departures.length,1);assert.equal(r.departures[0].bookingId,"10");
  assert.equal(r.summary.roomNightsSold,2);assert.equal(r.summary.availableRoomNights,4);
  assert.equal(r.summary.netRoomRevenue,1800);assert.equal(r.summary.unpaidAmount,0);
  assert.equal(r.summary.adr,900);assert.equal(r.summary.revpar,450);
  assert.equal(r.dailyRooms.length,2); assert.equal(r.dailyRooms[0].net,900); assert.equal(r.dailyRooms[0].occupancy,50);
  assert(!JSON.stringify(r).includes("9999991234"));
  const c=ctx.buildStaffCombinedBusinessReport({foodReport:food(),roomReport:r,period});
  assert.equal(c.summary.combinedRevenue,1990);
});
test("returned excess receipt stays in cashbook without reducing room revenue twice",()=>{
  const one={...stay,check_in_date:"2026-04-01",check_out_date:"2026-04-02",total_nights:1,total_amount:11.20,advance_paid:11.20};
  const data={bookings:[one],payments:[11.20,2].map(amount=>({amount,payment_status:"paid",booking_id:11})),
    refunds:[{booking_id:11,amount:2}]};
  const r=ctx.buildStaffRoomBusinessReport({period,hotelSlug:"sample",data});
  assert.equal(r.summary.netRoomRevenue,11.2);
  assert.equal(r.summary.paidAmount,11.2);
  assert.equal(r.summary.unpaidAmount,0);
  assert.equal(r.summary.refunds,0);
  assert.equal(r.summary.returnedAdvances,2);
  assert.equal(r.guestStays[0].returnedAdvance,2);
  assert.equal(r.dailyRooms[0].net,11.2);
  data.refunds[0].amount=3;
  const mixed=ctx.buildStaffRoomBusinessReport({period,hotelSlug:"sample",data});
  assert.equal(mixed.summary.refunds,1);
  assert.equal(mixed.summary.returnedAdvances,2);
  assert.equal(mixed.guestStays[0].net,10.2);
});
test("partial stays reconcile to the paise across adjoining days",()=>{
  const data={bookings:[{...stay,total_amount:101,tax_amount:10,advance_paid:50}],
    payments:[{booking_id:11,payment_status:"paid",amount:50}],refunds:[{booking_id:11,amount:1}]};
  const report=range=>ctx.buildStaffRoomBusinessReport({period:range,hotelSlug:"sample",data});
  const full=report(reportPeriod({range:"all"}));
  const parts=full.dailyRooms.map(({date})=>report(reportPeriod({range:"custom",fromDate:date,toDate:date})).guestStays[0]);
  assert.deepEqual(parts.map(a=>a.net),full.dailyRooms.map(a=>a.net));
  for(const key of ["gross","tax","net","paid","due","advance","refund"]) {
    assert.equal(parts.reduce((n,s)=>n+Math.round(s[key]*100),0),Math.round(full.guestStays[0][key]*100),key);
  }
});
test("report summary money fields are exact to the paise",()=>{
  const orders=[0.1,0.2].map((v,id)=>({id,status:"completed",payment_status:"paid",totals:{total:v},created_at:"2026-04-01T03:00:00Z"}));
  const f=ctx.buildStaffBusinessReport({hotelSlug:"sample",period,orders});
  assert.equal(f.summary.paidRevenue,0.3);
  const r=ctx.buildStaffRoomBusinessReport({hotelSlug:"sample",period,data:{bookings:orders.map(o=>({
    ...stay,id:o.id+1,total_amount:o.totals.total,check_in_date:"2026-04-01",total_nights:2
  }))}});
  assert.equal(r.summary.netRoomRevenue,0.3);
  assert.equal(ctx.buildStaffCombinedBusinessReport({foodReport:f,roomReport:r,period}).summary.combinedRevenue,0.6);
});
test("orders without payment status are identified for verification",()=>{
  const report=ctx.buildStaffBusinessReport({hotelSlug:"sample",period,orders:[
    {id:9,status:"completed",payment_status:null,totals:{total:42},created_at:"2026-04-01T03:00:00Z"}]});
  assert.equal(report.register[0].paymentUnverified,true);
  assert.equal(report.summary.unpaidAmount,42);
  assert.equal(report.summary.paidRevenue,0);
});
test("stay registers do not silently drop rows after 100",()=>{
  const r=ctx.buildStaffRoomBusinessReport({period,hotelSlug:"sample",data:{bookings:Array.from({length:128},(_,id)=>({
    ...stay,id,check_in_date:"2026-04-01",check_out_date:"2026-04-02",total_nights:1
  }))}});
  assert.equal(r.arrivals.length,128);assert.equal(r.departures.length,128);assert.equal(r.guestStays.length,128);
  assert.equal(r.dailyRooms[0].revpar,null);
});

test("business and front desk routes enforce scope and feature gates before reading registers",async()=>{
  const handlers={}, reads=[];
  const extra={
    ...ctx,...require("../utils/hotel-feature-settings"),
    router:{get(path,...chain){handlers[path]=chain.at(-1)}},
    console,requireStaffAuth(){},requireStaffManagerAccess(){},scope:req=>req.staffHotelSlug,
    fail(_res,err){throw err}, reportPeriod,reportRows:require("../utils/room-report-data").reportRows,
    projectFeatures:(_,features)=>features,
    fetchHotelFeatureConfig:async()=>({}),getStaffReportPeriod:registers.reportPeriod,
    getOrderCreatedByStaffMap:async()=>new Map(),attachRefunds:async()=>{},
    readReportCollections:async req=>{reads.push(req.staffHotelSlug);return {byMethod:[]}},
    fetchStaffRoomReportData:async ({hotelSlug})=>{reads.push(hotelSlug);return {}},
    fetchStaffOrdersForBusinessReport:async ({hotelSlug})=>{reads.push(hotelSlug);return {orders:[]}},
    supabase:{from(table){return {select(){return this},order(){return this},gte(){return this},lt(){return this},lte(){return this},
      eq(column,value){assert.equal(column,"hotel_slug");reads.push(value);return this},
      async range(){const data=table==="room_booking_payments"?[0.1,0.2].map(amount=>({amount,payment_status:"paid"})):[];return {data,count:data.length}}}}}
  };
  const roomSource=fs.readFileSync(require.resolve("../routes/staff-room-management"),"utf8");
  vm.runInNewContext(src.slice(src.indexOf('router.get("/reports/business"'),src.indexOf('router.get("/reservations"')),extra);
  const front=roomSource.slice(roomSource.indexOf('router.get("/reports/summary"'));
  vm.runInNewContext(front.slice(0,front.indexOf("\n});")+4),extra);
  for(const [path,handler] of Object.entries(handlers)){
    for(const slug of ["alpha","beta"]) for(const enabled of [false,true]){
      reads.length=0;
      const flags=extra.normalizeHotelFeatureConfig({enableFoodModule:true,enableRoomModule:true,enableFoodReports:true,
        enableRoomReports:enabled,enableCombinedReports:enabled});
      const res={code:200,status(n){this.code=n;return this},json(data){this.data=data},set(k,v){assert.match(v,/no-store/)}};
      await handler({staffHotelSlug:slug,staffPlan:flags,hotelFeatureConfig:flags,
        query:{type:"combined",range:"today",hotelSlug:"another"}},res);
      assert.equal(res.code,enabled?200:403,path);
      if(!enabled) assert.equal(reads.length,0);
      else {assert(reads.length>=4);assert(reads.every(key=>key===slug));assert(res.data.success);
        if(path==="/reports/summary") assert.equal(res.data.summary.payments,0.3);
      }
    }
  }
  assert.equal(Object.keys(handlers).length,2);
});
