"use strict";
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict");
const {chromium}=require("playwright-core");
module.exports=async(app,base,group)=>{
  const root=path.resolve(__dirname,"../../frontend");
  const html=fs.readFileSync(path.join(root,"staff-orders.html"),"utf8");
  const markup=html.match(/<dialog id="stayDesk"[\s\S]*?<\/dialog>/)[0];
  for(const file of ["js/staff-folios.js","css/staff-operations.css"])
    app.get("/"+file,(req,res)=>res.sendFile(path.join(root,file)));
  app.get("/",(req,res)=>res.send(`<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/css/staff-operations.css">
    <button data-stay-desk>Groups &amp; folios</button>
    ${markup}<script>const STAFF_STATE={staffUser:{hotelSlug:'orchid'}},STAFF_API_BASE="/api/staff";
    async function staffFetchJson(url,opts){const r=await fetch(url,opts);const d=await r.json();if(!r.ok)throw Error(d.message);return d;}
    </script><script src="/js/staff-folios.js"></script>`));
  const browser=await chromium.launch({headless:true,channel:"chrome"});
  try{
    const p=await browser.newPage();p.setDefaultTimeout(4700);
    const errors=[];p.on("pageerror",e=>errors.push(e.message));p.on("dialog",d=>d.accept());
    const click=name=>p.getByRole("button",{name,exact:true}).first().click();
    const wait=text=>p.getByText(text,{exact:true}).first().waitFor();
    const fill=(key,val)=>p.locator('[name="'+key+'"]').first().fill(val);
    await p.goto(base);await click("Groups & folios");
    for(const width of [320,390,768,1366]){
      await p.setViewportSize({width,height:810});
      for(const tab of ["Groups","Folios","Laundry & minibar","Companies","Banquets","Receipts","Billing"]){
        await click(tab);assert(await p.locator("#stayDesk").evaluate(e=>e.scrollWidth<=e.clientWidth+1),tab+" overflow "+width);
      }
    }
    await click("Groups");await click("+ Group booking");await fill("from",group.from);await fill("to",group.to);
    await click("Check availability");await fill("name","Browser QA");await fill("phone",group.phone);
    for(const i of [3,4]){
      await p.locator('[name="selected"][value="'+i+'"]').check();await fill("guest"+i,"Guest "+i);
    }
    await click("Review charges");await p.getByRole("button",{name:/Reserve ·/}).click();await wait("Saved.");
    await click("Split / assign");await click("+ Payer");
    await p.locator('[name="amount"]').first().fill("1000");await p.locator('[name="amount"]').last().fill("1000");
    await p.locator('[name="payer"]').last().selectOption("master");await click("Save allocation");await wait("Saved.");
    await p.locator('[name="payerFilter"]').selectOption({index:1});
    assert.equal(await p.locator("#stayContent .op-panel").first().locator("tbody tr").count(),1);
    await click("Laundry & minibar");await click("+ Post charge");await p.locator('[name="booking"]').selectOption({index:1});
    await p.locator('[name="type"]').selectOption("Minibar");await fill("name","Water");await fill("rate","45");
    await click("Save");await wait("Saved.");
    await click("Banquets");await click("+ Event");await p.locator('[name="venue"]').selectOption({index:1});
    await fill("name","Function");await fill("customer","Test");await fill("contact","1234567890");
    const later=new Date(Date.now()+30*86400000).toISOString().slice(0,10);
    await fill("start",later+"T10:00");await fill("end",later+"T13:00");
    await fill("package","Breakfast");await fill("rate","200");await click("Save");await wait("Saved.");
    await click("Confirm");await wait("Saved.");await p.reload();await click("Groups & folios");
    await wait("Browser QA");await click("Companies");
    await p.locator("#stayContent tbody tr").filter({hasText:"Company A"}).getByRole("button",{name:"View",exact:true}).click();
    await wait("Company A");
    await click("Billing");
    await p.locator("#stayContent tbody tr").filter({hasText:"Guest"}).getByRole("button",{name:"View",exact:true}).last().click();
    await wait("QA Test");
    await click("Banquets");assert.match(await p.locator("#stayContent").innerText(),/Function/);
    assert.deepEqual(errors,[]);
    console.log("28 layouts + new group, split folio, minibar, banquet hold/confirm, reload, corporate document and invoice OK");
  }finally{await browser.close();}
};
