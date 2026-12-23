"use strict";
// Opt-in headless Chromium on the same local, transaction-backed fixture as the API tests.
const {chromium}=require("playwright-core");
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict");
module.exports=async(app,base)=>{
  const root=path.resolve(__dirname,"../../frontend");
  const html=fs.readFileSync(path.join(root,"staff-orders.html"),"utf8");
  const markup=html.match(/<dialog id="opsDesk"[\s\S]*?<\/dialog>/)[0];
  const cash=html.match(/<dialog id="cashDesk"[\s\S]*?<\/dialog>/)[0];
  for(const file of ["js/staff-operations.js","js/staff-cashier.js","css/staff-operations.css"])
    app.get("/"+file,(req,res)=>res.sendFile(path.join(root,file)));
  app.get("/",(req,res)=>res.send(`<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/css/staff-operations.css">
    <button data-ops="books">Accounts</button><button data-ops="checks">Checks</button><button data-ops="floor">Tables</button>
    ${cash}${markup}<script>const STAFF_STATE={staffUser:{hotelSlug:'fixture'}},STAFF_API_BASE="/api/staff";
    function escapeHTML(s){return s;}
    function setStaffProfileMenuExpanded(){}async function loadStaffOrders(){}
    async function staffFetchJson(url,opts){const r=await fetch(url,opts);const d=await r.json();if(!r.ok)throw Error(d.message);return d;}
    </script><script src="/js/staff-cashier.js"></script><script src="/js/staff-operations.js"></script>`));
  const browser=await chromium.launch({headless:true,channel:"chrome"});
  try{
    const p=await browser.newPage();
    p.setDefaultTimeout(5000);
    const errors=[];p.on("pageerror",e=>errors.push(e.message));
    p.on("dialog",d=>d.accept());
    const click=text=>p.getByRole("button",{name:text,exact:true}).first().click();
    const wait=text=>p.getByText(text,{exact:true}).first().waitFor();
    const fill=(key,val)=>p.locator('[name="'+key+'"]').first().fill(val);
    await p.goto(base);
    await click("Accounts");
    const tabs=["Stock","Recipes","Purchases & suppliers","Expenses","Khata","Profit & loss","History"];
    for(const width of [320,390,768,1366]){
      await p.setViewportSize({width,height:800});
      for(const tab of tabs){
        await click(tab);
        assert(await p.locator("#opsDesk").evaluate(e=>e.scrollWidth<=e.clientWidth+1),tab+" overflow "+width);
      }
    }
    await click("Stock");await click("+ Ingredient");await fill("name","Green tea");await fill("cost","75");
    await p.locator('[name="unit"]').selectOption("kg");await click("Save ingredient");await wait("Saved.");
    await p.reload();await click("Accounts");await wait("Green tea");
    await click("Recipes");await click("Edit");await fill("qty","0.2");await click("Save recipe");await wait("Saved.");
    await click("Expenses");await click("+ Expense");await fill("category","Petrol");await fill("note","Trip");
    await p.locator('[name="method"]').selectOption("petty");await fill("amount","2.45");await click("Save expense");
    await wait("Saved.");await click("Profit & loss");await wait("Petrol");
    await click("Khata");await click("Ledger");await wait("Account · Period entries");
    await click("Close");await click("Checks");await p.locator('[name="order"]').selectOption("2");
    await click("Assign items");await fill("q0_0","1");await fill("q1_0","1");await click("Save guest checks");
    await wait("Go to payment");assert.equal(await p.locator(".op-check").count(),2);
    await p.locator('[name="guestMethod1"]').selectOption("upi");await click("Go to payment");
    await p.locator("#cashDesk .cd-line").first().waitFor();
    assert.deepEqual(await p.locator("#cashDesk [name=amount]").evaluateAll(a=>a.map(x=>Number(x.value))),[52.5,52.5]);
    await p.keyboard.press("Escape");await click("Tables");await p.locator('[name="from"]').selectOption("T2");
    await p.locator('[name="to"]').selectOption("T1");await click("Review move");await wait("Seating updated.");
    await click("Refresh");await p.locator('[name="from"] option[value="T1"]').waitFor({state:"attached"});
    assert.deepEqual(errors,[]);
    console.log("Chromium · 28 viewport/tab layouts, stock persistence, recipe, expense, P&L, ledger, split and move");
  }finally{await browser.close();}
};
