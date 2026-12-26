"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {randomUUID}=require("node:crypto");
Object.assign(process.env,{NODE_ENV:"test",SUPABASE_URL:"https://guest.invalid",SUPABASE_SERVICE_ROLE_KEY:randomUUID(),JWT_SECRET:randomUUID()});
const {command,services,processGuest,labels}=require("../utils/guest-service");
const {apply,present,models}=require("../routes/owner-settings");
const {guestOriginHost}=require("../saas/site-origin");
const {buildReadOnlyTrackingAssistantReply}=require("../utils/tracking-assistant");
const input=service=>({requestId:randomUUID(),service,note:"Question"});
const qr={table_active:true,status:"confirmed",stage:"served",payment_status:"unpaid",billing_status:"not_billed"};
const web={status:"confirmed",kitchen_status:"preparing",recent:true,order_source:"website"};
test("a menu COD checkout without table metadata enables web tracking and leaves verified QR orders separate",()=>{
  const {buildQrContextToken,resolveVerifiedQrOrderContext}=require("../utils/qr-context");
  const source=require("node:fs").readFileSync(require.resolve("../routes/orders"),"utf8");
  const ctx={};
  require("node:vm").runInNewContext(
    source.slice(source.indexOf("function normalizeOptionalText("),source.indexOf("function cleanPhone("))+
    source.slice(source.indexOf("function getNormalizedOrderContext("),source.indexOf("function hasDineInTableContext(")),ctx);
  const hotelSlug="qa-menu";
  const direct=resolveVerifiedQrOrderContext({hotelSlug,strictRequired:true});
  assert.equal(direct.ok,true);
  const cols=ctx.getOrderContextColumns(direct.orderContext);
  assert.equal(cols.order_source,"website");
  assert.equal(cols.order_type,"standard");
  assert(!cols.table_number);
  assert(services({...cols,status:"new",recent:true},false).includes("delay"));
  const token=buildQrContextToken({hotelSlug,tableNumber:"QA01"});
  const signed=resolveVerifiedQrOrderContext({hotelSlug,orderContext:{qrContextToken:token},strictRequired:true});
  assert(signed.verified);
  const table=ctx.getOrderContextColumns(signed.orderContext);
  assert.equal(table.order_source,"qr");
  assert.equal(table.table_number,"QA01");
  assert.deepEqual(services({...table,status:"new",recent:true},false),[]);
});
test("each service follows the existing restaurant permission without replacing the rest of the profile",()=>{
  const original={theme:{colors:{primary:"#fff"},business:{restaurant:{open:"12:30"}}}};
  const all=Object.keys(labels);
  const off=Object.fromEntries(all.map(k=>["service_"+k,false]));
  assert.deepEqual(models.restaurant.parse(off),off);
  const updated=apply(original,"restaurant",off);
  assert.equal(updated.theme.business.restaurant.open,"12:30");
  assert.deepEqual(updated.theme.colors,original.theme.colors);
  assert.equal(original.theme.business.restaurant.guestService,undefined);
  assert.equal(present(updated,{restaurant:false}).data.restaurant,undefined);
  for(const k of all)assert.equal(present(updated,{restaurant:true}).data.restaurant["service_"+k],false);
  assert.equal(models.restaurant.safeParse({service_help:"yes"}).success,false);
  assert.equal(models.restaurant.safeParse({service_other:true}).success,false);
  assert.deepEqual(services({...qr,options:updated.theme.business.restaurant.guestService},true),[]);
  assert.deepEqual(services({...web,options:updated.theme.business.restaurant.guestService},false),[]);
});
test("table and website lifecycle rules",()=>{
  assert.equal(services(qr,true).length,6);
  for(const changes of [{stage:"cancelled"},{status:"completed"},{table_active:false},{billing_status:"closed"}])
    assert.deepEqual(services({...qr,...changes},true),[]);
  assert.ok(!services({...qr,payment_status:"paid"},true).includes("bill"));
  assert.equal(services(web,false).length,5);
  for(const changes of [{kitchen_status:"ready"},{status:"completed"},{status:"payment_pending"},{status:"cancelled"}])
    assert.deepEqual(services({...web,...changes},false),["payment","complaint"]);
  for(const changes of [{recent:false},{order_source:"qr"},{table_number:"T4"}])
    assert.deepEqual(services({...web,...changes},false),[]);
});
test("request allowlist, note and request ID validation",()=>{
  for(const bad of [input("toString"),input("refund"),{...input("change"),note:" "},{...input("water"),requestId:"x"},
    {...input("water"),note:"<html>"},{...input("help"),note:"x".repeat(281)}])assert.throws(()=>command(bad),e=>e.guestStatus===400);
  assert.equal(command({...input("help"),tableNumber:"T8"}).tableNumber,undefined);
});
test("tracking answers follow kitchen readiness while preserving lifecycle boundaries",()=>{
  for(const [status,kitchen_status,expected] of [["confirmed","ready","Ready"],["new","preparing","Preparing"],["new","accepted","Confirmed"],["new","delayed","Delayed"],["payment_pending","ready","Payment Pending"],["cancelled","ready","Cancelled"]]){
    const reply=buildReadOnlyTrackingAssistantReply({message:"What is my order status?",context:{trackingOrderId:"1",trackingToken:"fixture",pageScope:"order_tracking"},trackedOrder:{...web,status,kitchen_status}});
    assert.ok(reply.answer.includes(expected),reply.answer);
  }
});
test("guest PATCH is confined to the existing QR submission correction route",()=>{
  const check=path=>guestOriginHost({path,method:"PATCH",headers:{origin:"https://demo.servehotels.xyz"}});
  assert.equal(check("/api/public/qr/submissions/"+randomUUID()),"demo.servehotels.xyz");
  for(const path of ["/api/public/qr/orders","/api/staff/orders","/api/public/qr/submissions/foo","/api/order-tracking/123"])assert.equal(check(path),"");
});
test("QR writes require a matching session and CSRF before database dispatch",async t=>{
  const {app,links}=require("./fixtures/qr-session");
  const server=app.listen(0,"127.0.0.1");
  await require("node:events").once(server,"listening");t.after(()=>server.close());
  const base="http://127.0.0.1:"+server.address().port+"/api/public/qr/";
  const start=await fetch(base+links[0]+"/session",{method:"POST"});
  const url=base+"submissions/"+randomUUID()+"/service";
  assert.equal((await fetch(url,{method:"POST"})).status,401);
  const cookie=start.headers.get("set-cookie").split(";")[0];
  assert.equal((await fetch(url,{method:"POST",headers:{cookie,"X-QR-CSRF-Token":"wrong"}})).status,403);
});
