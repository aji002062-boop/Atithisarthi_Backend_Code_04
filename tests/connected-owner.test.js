"use strict";
// Offline HTTP contract tests. Isolate all Supabase adapters before loading routes.
const test=require("node:test");
const assert=require("node:assert/strict");
const http=require("node:http");
const crypto=require("node:crypto");
const bcrypt=require("bcryptjs");
const express=require("express");
const local=require("../saas/private-owner");
const {tenantId,propertyId,propertySlug:slug}=local.scope;
const secret=()=>crypto.randomBytes(40).toString("hex");
const pin=String(crypto.randomInt(10000000,99999999)), password=secret();
const detail={
  tenant:{tenantId,propertyId,propertySlug:slug,managed:true,state:"approved_for_test",isPubliclyActive:false},
  readiness:{ownerAssigned:true,configurationReady:true,publicGoLiveEnabled:false},
  subscription:{tenantId,providerMode:"mock_test",productionBillingEnabled:false,status:"trialing",recordedStatus:"trialing",
    periodEndsAt:new Date(Date.now()+3600000).toISOString(),graceEndsAt:new Date(Date.now()+7200000).toISOString(),
    contract:{capabilities:{pms:true,pos:true,reporting:true}}}
};
test("order invalidations reach only authorized viewers in the same hotel", t=>{
  const { EventEmitter }=require("node:events");
  const live=require("../utils/notification-live");
  const delivered=[];
  for(const context of [{hotelSlug:slug,canUseFood:true},{hotelSlug:"different",canUseFood:true},{hotelSlug:slug,canUseFood:false}]){
    const response={write(message){if(message.includes("order_changed")) delivered.push(context)}};
    t.after(live.subscribeToNotificationEvents({request:new EventEmitter(),response,context}));
  }
  assert.equal(live.publishOrderChange(slug),1);
  assert.deepEqual(delivered,[{hotelSlug:slug,canUseFood:true}]);
});

test("commercial window, completion rights, plan capabilities and expiry",()=>{
  const sub=detail.subscription;
  assert(local.allowed(sub,"pms","create"));
  assert(local.allowed(sub,"pos","create"));
  assert(!local.allowed(sub,"website","create"));
  assert(!local.allowed(sub,"pos","create",Date.parse(sub.graceEndsAt)));
  assert(!local.allowed({...sub,recordedStatus:"pending_payment"},"pos","create"));
  assert(local.allowed({...sub,recordedStatus:"pending_payment"},"pos","complete"));
  assert(!local.allowed({...sub,recordedStatus:"cancelled"},"pms","create",Date.parse(sub.periodEndsAt)));
});
test("private flow uses admin reauthentication, separate owner PIN, RBAC and live scope",async t=>{
  const origin="http://localhost:5501";
  assert(!local.forSlug(slug));
  Object.assign(process.env,{NODE_ENV:"development",SERVEHOTELS_CONNECTED_LOCAL:"true",PORT:"5001",
    SUPABASE_URL:"https://bshkrtyrykaxaypzntzv.supabase.co",SUPABASE_SERVICE_ROLE_KEY:"offline",
    TENANT_DATABASE_URL:"postgresql://offline.invalid/postgres?sslmode=verify-full",FRONTEND_URL:origin,ADMIN_URL:origin,
    ACCESS_TOKEN_SECRET:secret(),JWT_SECRET:secret(),REFRESH_TOKEN_HMAC_SECRET:secret(),QR_CONTEXT_SIGNING_SECRET:secret(),
    AUTH_RBAC_ENFORCEMENT_ENABLED:"true",AUTH_SESSION_ISSUANCE_ENABLED:"true",TENANT_RUNTIME_ENABLED:"true",
    TENANT_RUNTIME_WRITES_ENABLED:"true",TENANT_RUNTIME_STAFF_SESSION_ENABLED:"true",TASK8_CONTROL_PLANE_ENABLED:"true",
    TASK8_ENTITLEMENT_ENFORCEMENT_ENABLED:"true",AUTH_LEGACY_TOKEN_ACCEPTED:"false"});
  local.install();
  assert(!local.forSlug("grand-paid-test-01"));
  process.env.SUPABASE_URL="https://offline.invalid";
  const db=require("../utils/tenant-database"), auth=require("../utils/auth-session");
  const staff={id:"15",tenant_id:tenantId,property_id:propertyId,hotel_slug:slug,role:"owner",display_name:"Test",kds_role:"general"};
  const hash=bcrypt.hashSync(pin,4);
  const base={enable_room_module:true,enable_food_module:true,enable_room_booking:false,enable_food_ordering:false};
  const admin={principal_type:"platform_admin",principal_id:"1",session_id:crypto.randomUUID(),version:1};
  const token=auth.signAccessToken(admin,admin.session_id);
  const creds={principal_id:"1",password_hash:bcrypt.hashSync(password,4)};
  auth.getAdminLoginPrincipal=async()=>creds;
  auth.recordSecurityEvent=async()=>{};
  auth.validateSession=async d=>{if (d.sid!==admin.session_id) throw Error("unauthorized");return admin};
  let taxSettings=null, audited=false;
  const supabase=require("../utils/supabase").supabase;
  const paidRoom={order_type:"room_service",status:"new",room_booking_id:29,payment_status:"paid",billing_status:"billed",items:[]};
  let servedTable=null;
  supabase.from=name=>{
    if (["orders","room_bookings","order_rounds"].includes(name)) {
      const rows = {
        orders:[{...paidRoom,id:76},{...paidRoom,id:77,room_booking_id:30},
          {...paidRoom,id:78,payment_status:"unpaid"},
          {id:80,order_type:"dine-in",status:"new",kitchen_status:"ready",items:[{name:"Tea"},{name:"Coffee",orderRoundSequence:2}]}],
        room_bookings:[{id:29,booking_status:"checked_out"},{id:30,booking_status:"checked_in"}],
        order_rounds:[{order_id:"80",sequence_number:2,status:"new",items:[{name:"Coffee"}]}]
      };
      if (servedTable && name==="orders") rows.orders.push(servedTable);
      return {data:rows[name],select(){return this},order(){return this},limit(){return this},gte(){return this},
        is(){return this},async maybeSingle(){return {data:this.data[0]}},
        eq(field,value){if(field==="hotel_slug")assert.equal(value,slug);
          else this.data=this.data.filter(row=>String(row[field])===String(value));return this},
        neq(field,value){this.data=this.data.filter(row=>String(row[field])!==String(value));return this},
        in(field,ids){this.data=this.data.filter(row=>ids.map(String).includes(String(row[field])));return this}};
    }
    if (name==="tenants") return {select:()=>({eq:()=>({maybeSingle:async()=>({data:{status:"active"}})})})};
    return {select(){return this},eq(key,value){assert.equal(key,"hotel_slug");assert.equal(value,slug);return this},
      order(){return this},limit(){return this},data:[],
      async maybeSingle(){return {data:name==="hotel_feature_settings"?base:taxSettings}}};
  };
  require("../utils/tenant-route-database").getStaffTenantMutationClient=async req=>{
    assert.equal(req.staffHotelSlug,slug);
    return {rpc(){throw Error("Unexpected legacy checkout")},from:name=>({insert([row]){
      assert.equal(row.hotel_slug,slug);
      if (name==="room_operation_audit") {
        audited=row.action==="room_tax_settings_updated";
        return {error:null};
      }
      assert.equal(name,"hotel_room_tax_settings");
      taxSettings=row;
      return {select:()=>({single:async()=>({data:row})})};
    }})};
  };
  db.withTenantTransaction=async(scope,work)=>{
    assert.equal(String(scope.propertyId),propertyId);
    assert.equal(scope.tenantId,tenantId);
    return work({query:async(sql,args)=>{
      if(sql.includes("hotel_feature_settings"))return {rows:[{payload:base}]};
      assert(sql.includes("saas_control.execute") && sql.includes("h.is_active=false"));
      assert.deepEqual(args,[admin.session_id,"1",tenantId,propertyId,slug,"15"]);
      return {rows:[{...staff,detail,...(sql.includes("a.pin_hash")?{pin_hash:hash}:{})}]};
    }});
  };
  const app=express();
  app.use(express.json());
  app.use("/api/admin/saas",require("../saas/router").createSaasRouter());
  const gate=require("../middleware/require-staff-auth").requireStaffAuth;
  for(const path of ["/api/staff/orders","/api/staff/room-booking/bookings"]) {
    app.post(path,gate,(req,res)=>res.json({scope:req.staffHotelSlug,ordering:local.ordering({exists:true,schemaReady:true,hotelSlug:slug}).staffOrderingEnabled}));
  }
  let finalized=0;
  require("../utils/task6-room-checkout-finalizer").settleTask6RoomCheckout=async context=>{
    assert(local.checkoutEnabled());
    assert.equal(context.hotelSlug,slug);
    assert.equal(context.actorRole,"owner");
    assert.equal(context.bookingId,"77");
    assert.equal(context.amount,532);
    assert.equal(context.paymentMethod,"cash");
    finalized++;
    return {ok:true,atomicFinalizer:true,checkoutBill:{provisional:false},settledOrderCount:1};
  };
  app.use("/api/staff/room-booking",require("../routes/staff-room-booking"));
  app.use("/api/staff/room-management",require("../routes/staff-room-management"));
  app.use("/api/staff",require("../routes/staff"));
  const server=app.listen(0,"127.0.0.1");
  await require("node:events").once(server,"listening");
  t.after(()=>{local.stop();server.close()});
  function call(path,data,bearer="",headers={},method=data?"POST":"GET") {
    return new Promise((resolve,reject)=>{
      const req=http.request({hostname:"127.0.0.1",port:server.address().port,path:"/api/"+path,
        method,headers:{Host:"localhost:5001",Origin:origin,Authorization:"Bearer "+bearer,
          "Content-Type":"application/json",...headers}},res=>{
        let body="";res.on("data",chunk=>body+=chunk);res.on("end",()=>resolve({status:res.statusCode,data:JSON.parse(body)}));
      });
      req.on("error",reject);req.end(data?JSON.stringify(data):undefined);
    });
  }
  const activate="admin/saas/private-owner", start={action:"start",slug,password}, login={hotelSlug:slug,pin};
  assert.equal((await call("staff/login",login)).status,403);
  assert.equal((await call(activate,start)).status,401);
  assert.equal((await call(activate,start,token,{Origin:"https://outside.invalid"})).status,403);
  assert.equal((await call(activate,{...start,password:"wrong-password"},token)).status,401);
  assert.equal((await call(activate,start,token)).status,200);
  assert.equal((await call("staff/login",{...login,pin:"00000000"})).status,401);
  const owner=await call("staff/login",login);
  assert.equal(owner.status,200);
  assert.equal(owner.data.staffUser.role,"owner");
  assert(owner.data.staffUser.features.enableRoomBooking);
  assert(!JSON.stringify(owner).includes(hash));
  assert(!local.current(slug));
  assert.equal(local.features(base,slug).enable_room_booking,false);
  const bearer=owner.data.token;
  const me=await call("staff/me",null,bearer);
  assert.equal(me.status,200);
  assert.equal(owner.data.staffUser.privateCheckout,true);
  assert.equal(me.data.staffUser.privateCheckout,true);
  const queue=await call("staff/kds/orders?includeServed=false",null,bearer);
  assert.equal(queue.status,200,queue.data.message);
  assert.deepEqual(queue.data.orders.map(o=>String(o.id)),["77","78","80","80"]);
  assert.deepEqual(queue.data.orders.slice(-2).map(o=>[o.effectiveKitchenStatus,o.items.map(i=>i.name)]),
    [["ready",["Tea"]],["new",["Coffee"]]]);
  const list=await call("staff/orders",null,bearer);
  assert.equal(list.status,200);
  assert.equal(list.data.orders.find(o=>String(o.id)==="80").rounds[0].sequence,2);
  servedTable={id:81,table_number:"T01",order_type:"dine-in",status:"completed",kitchen_status:"served",
    billing_status:"not_billed",payment_status:"unpaid",items:[]};
  const table=async()=> (await call("staff/orders/table-activity/81",null,bearer)).data.order;
  assert.equal((await table()).canAddItems,true);
  servedTable.billing_status="billed";
  assert.equal((await table()).canAddItems,false);
  servedTable.billing_status="not_billed";
  servedTable.payment_status="paid";
  assert.equal((await table()).canAddItems,false);
  assert(!local.checkoutEnabled());
  assert(!local.scoped(detail.subscription,()=>local.checkoutEnabled(),"another-session"));
  const checkout="staff/room-booking/bookings/77/combined-checkout";
  const charge={amount:532,paymentMethod:"cash",idempotencyKey:crypto.randomUUID(),currency:"INR"};
  assert.equal((await call(checkout,charge,bearer,{Origin:"https://outside.invalid"})).status,401);
  assert.equal(finalized,0);
  const result=await call(checkout,charge,bearer);
  assert.equal(result.status,201,JSON.stringify(result.data));
  assert.equal(result.data.atomicFinalizer,true);
  assert.equal(finalized,1);
  assert.equal((await call("staff/me",null,bearer,{Origin:"https://outside.invalid"})).status,401);
  assert.equal((await call("staff/orders",{},bearer)).data.ordering,true);
  assert.equal((await call("staff/room-booking/bookings",{},bearer)).status,200);
  const config="staff/room-management/configuration", tax="staff/room-management/tax/settings";
  const form={gstEnabled:false,gstRegistered:false,defaultTaxMode:"exclusive",defaultSupplyType:"intrastate",invoiceType:"guest_folio",roundingRule:"half_up"};
  const initial=await call(config,null,bearer);
  assert.equal(initial.status,200);
  assert.equal(initial.data.roomTax.settings,null);
  assert.equal((await call(tax,{...form,gstEnabled:true},bearer,{},"PUT")).status,400);
  assert.equal(taxSettings,null);
  const saved=await call(tax,form,bearer,{},"PUT");
  assert.equal(saved.status,200,saved.data.message);
  assert(audited);
  assert.equal((await call(config,null,bearer)).data.roomTax.settings.is_configured,true);
  const taxes=await require("../utils/room-tax").resolveRoomTaxes({supabaseClient:supabase,hotelSlug:slug,
    lines:[{amount:1500,effectiveDate:"2026-12-14"}]});
  assert.equal(taxes[0].totalTax,0);
  assert.equal(taxes[0].totalAmount,1500);
  assert.equal((await call("staff/ordering-settings/payment-methods",{},bearer,{},"PATCH")).status,403);
  detail.subscription.contract.capabilities.pms=false;
  assert.equal((await call(tax,form,bearer,{},"PUT")).status,403);
  detail.subscription.contract.capabilities.pms=true;
  detail.subscription.recordedStatus="suspended";
  assert.equal((await call(tax,form,bearer,{},"PUT")).status,403);
  assert.equal((await call("staff/orders",{},bearer)).status,403);
  detail.subscription.recordedStatus="trialing";
  detail.tenant.state="suspended";
  assert.equal((await call("staff/me",null,bearer)).status,401);
  detail.tenant.state="approved_for_test";
  assert(!local.grantOpen());
  assert.equal((await call(activate,start,token)).status,200);
  const next=(await call("staff/login",login)).data.token;
  assert.equal((await call("staff/logout",{},next,{"X-Auth-Intent":"session-logout"})).status,200);
  assert(!local.isSession(auth.verifyAccessToken(next).sid));
  assert.equal((await call(activate,{action:"stop",slug},token)).status,200);
  assert.equal((await call(checkout,charge,next)).status,401);
  assert.equal(finalized,1);
  assert.equal((await call("staff/login",login)).status,403);
});
