"use strict";
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict");
const express=require("express"),OTP=require("otpauth");
const {chromium}=require("playwright-core");

// Local isolated release only. Keep the existing login handler, signing, SQL
// guard, founder service and PDF rendering. Fixture the unrelated listing.
module.exports=async function({db,tx,store,user,password,tenant,invoice}){
 const runtime=require("../utils/tenant-database");
 runtime.withAuthTransaction=tx;
 const live=require("../utils/auth-session");
 const app=express();
 app.use(express.json());
 app.post("/api/auth/refresh",(req,res)=>res.status(401).json({success:false}));
 app.use("/api/auth",require("../routes/auth"));
 const fake={tenantId:tenant,propertyId:"17",propertySlug:"narmada-qa",managed:true,displayName:"Narmada QA",privateClient:true,businessType:"hotel_restaurant",state:"approved_for_test"};
 const listing={tenants:[fake]};
 const prices={plans:[{planVersionId:require("node:crypto").randomUUID(),code:"qa",name:"Current",currency:"INR",amountMinor:199900,
   taxReviewed:true,taxBps:1800,interval:"month",capabilities:{pos:true,pms:true},limits:{staff:20,properties:1,outlets:1,rooms:15}}]};
 const detail={tenant:fake,invoices:[{invoiceId:invoice,number:"SH-01",amountMinor:120000,taxMinor:21600,totalMinor:141600,currency:"INR"}]};
 const sessions={...live,validateSession:async claims=>{
   const row=(await db.query("select * from auth_sessions where id=$1 and revoked_at is null and refresh_expires_at>now()",[claims.sid])).rows[0];
   assert(row);
   return {principal_id:row.admin_user_id,principal_type:"platform_admin",email:user.email,session_id:row.id,version:row.version};
 }};
 app.use("/api/admin/saas",require("../saas/router").createSaasRouter({
   sessions,store:{...store,workspace:async()=>listing,portfolio:async()=>({clients:[]}),
     execute:async(req,cmd)=>{assert.equal(cmd.operation,"plans.list");return prices;},
     readScope:async()=>({listing,detail,prices})}
 }));
 const base=path.resolve(__dirname,"../..");
 const receipt=JSON.parse(fs.readFileSync(path.join(base,".cache/task7e/frontend/cloudflare-test-receipt.json")));
 const root=path.resolve(base,receipt.artifact);
 assert(root.startsWith(path.join(base,".cache","task7e","frontend","cloudflare-test-")));
 const html=fs.readFileSync(path.join(root,"saas/index.html"),"utf8");
 const server=app.listen(0,"127.0.0.1");await new Promise(r=>server.once("listening",r));
 const origin="http://127.0.0.1:"+server.address().port;
 app.get(["/saas/","/saas/dashboard"],(req,res)=>res.send(html.replaceAll(receipt.backendBaseUrl,origin)));
 app.use(express.static(root));
 let browser,step="login";
 const result=[],errors=[];
 try{
  browser=await chromium.launch({channel:"chrome",headless:true});
  const ctx=await browser.newContext({acceptDownloads:true,viewport:{width:1366,height:800}});
  await ctx.route("**/*",route=>route.request().url().startsWith(origin+"/")?route.continue():route.abort());
  const p=await ctx.newPage();p.setDefaultTimeout(5200);
  p.on("pageerror",err=>errors.push(err.name));
  p.on("response",r=>{if(r.url().includes("/api/"))result.push([new URL(r.url()).pathname,r.status()]);});
  const get=s=>p.locator(s),button=name=>p.getByRole("button",{name,exact:true});
  const click=name=>button(name).first().click();
  const nav=async name=>{
    if(await get("#open-menu").isVisible())await get("#open-menu").click();
    await get('.nav-item[data-view="'+name+'"]:visible').first().click();
  };
  const fit=async()=>assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  const login=async()=>{
    await ctx.clearCookies();await p.evaluate(()=>localStorage.clear());await p.goto(origin+"/saas/");
    await get("#adminLoginForm input[name=email]").fill(user.email);
    await get("#adminLoginForm input[name=password]").fill(password);
    await click("Sign in");
  };
  await p.goto(origin+"/saas/");await login();
  await get("#adminLoginForm").waitFor({state:"detached"});
  step="analytics";
  await nav("revenue");await get(".founder-trend").waitFor();assert.equal(await get(".founder-trend>div").count(),12);
  assert.match(await get(".founder-metrics strong").first().textContent(),/100/);
  for(const width of [1366,768,390,320]){
    await p.setViewportSize({width,height:780});await fit();
  }
  await p.setViewportSize({width:1366,height:810});
  await nav("subscriptions");
  for(const name of ["Invoice PDF","Handover PDF"]){
    step=name;
    await click(name);
    const [d]=await Promise.all([p.waitForEvent("download"),get("#action-dialog a[download]").click()]);
    const file=fs.readFileSync(await d.path());
    assert(file.length>6000&&file.subarray(0,5).toString()==="%PDF-");
    await get("#dialog-close").click();
  }
  step="GST billing and registration checks";
  await nav("billing");
  const download=async(name)=>{
    await click(name);
    const [d]=await Promise.all([p.waitForEvent("download"),get("#action-dialog a[download]").click()]);
    const file=fs.readFileSync(await d.path());
    assert(file.length>6000&&file.subarray(0,5).toString()==="%PDF-");
    const filename=d.suggestedFilename();
    await get("#dialog-close").click();
    return filename;
  };
  await download("Sample PDF");
  await click("Edit supplier");
  const fill=(name,value)=>get("#action-dialog [name="+name+"]").fill(value);
  const check=name=>get("#action-dialog [name="+name+"]").check();
  await fill("name","QA Platform Legal");
  await check("confirmed");await check("standard");
  await fill("password",require("node:crypto").randomUUID());
  await click("Save supplier");
  await p.getByText(/password could not be verified/).waitFor();
  await fill("password",password);await click("Save supplier");
  await p.getByText("QA Platform Legal",{exact:true}).waitFor();
  step="GST client settings";
  await click("Edit client");
  await fill("name","Verified QA Recipient");
  await get("#action-dialog [name=state]").selectOption("27");
  await fill("address","QA Road, Mumbai");await fill("pin","400001");
  await check("confirmed");await fill("password",password);await click("Save client");
  await p.getByText(/IGST .*Place of supply/).waitFor();
  await p.reload();await nav("billing");
  await p.getByText("Verified QA Recipient",{exact:true}).waitFor();
  for(const width of [1280,768,390,320]){
    await p.setViewportSize({width,height:780});await fit();
  }
  await p.setViewportSize({width:1366,height:810});
  step="GST preview, original and supplier download";
  await download("Preview PDF");
  const original=await download("Invoice PDF");
  assert.match(original,/ServeHotels-invoice-(SH|UT)-/);
  assert.match(await download("Supplier copy"),/supplier-(SH|UT)-/);
  await nav("plans");await click("Copy to new version");
  assert.equal(await get("#action-dialog [name=amountMinor]").inputValue(),"199900");
  assert.equal(await get("#action-dialog [name=taxBps]").inputValue(),"1800");
  assert.equal(await get("#action-dialog [name=taxReviewed]").isChecked(),false);
  await get("#dialog-close").click();
  step="authenticator";
  await nav("security");await click("Set up authenticator");
  const pass=async()=>get("#action-dialog input[name=password]").fill(password);
  await pass();await click("Continue");
  const key=await get(".factor-key").textContent();
  const otp=new OTP.TOTP({secret:key});
  await pass();await get("#action-dialog input[name=code]").fill(otp.generate());
  await click("Verify & turn on");
  const recovery=await get(".factor-codes code").first().textContent();
  assert.equal(await get(".factor-codes code").count(),10);await click("I saved my codes");
  await button("Replace recovery codes").waitFor();
  await p.setViewportSize({width:375,height:750});await fit();
  step="2FA challenge";
  const challenge=async value=>{
    await login();
    const factor=get("#adminLoginForm input[name=code]");
    await factor.waitFor();
    assert(await factor.isVisible());
    await factor.fill(value);
    await click("Sign in");
  };
  await challenge(otp.generate({timestamp:Date.now()+30000}));
  await get("#adminLoginForm").waitFor({state:"detached"});
  step="recovery";
  await challenge(recovery);await get("#adminLoginForm").waitFor({state:"detached"});
  step="replay";
  await challenge(recovery);
  await p.getByText(/Code incorrect or already used/).waitFor();
  assert.deepEqual(errors,[]);
 }catch(e){
   console.log("Failed step",step,errors,result.slice(-10));
   throw e;
 }finally{if(browser)await browser.close();server.close();}
};
