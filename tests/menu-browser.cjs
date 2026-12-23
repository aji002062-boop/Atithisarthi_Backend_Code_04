"use strict";
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict");
const {chromium}=require("playwright-core");
const {crc32,deflateRawSync}=require("node:zlib");
function zip(entries){
  const parts=[],directory=[];
  let size=0;
  const word=x=>Buffer.from([x,x>>8]),dword=x=>Buffer.from([x,x>>8,x>>16,x>>24]);
  for(const [name,raw] of entries){
    const data=Buffer.from(raw),file=Buffer.from(name),packed=deflateRawSync(data);
    const fields=[word(20),word(0),word(8),dword(0),dword(crc32(data)),dword(packed.length),dword(data.length),word(file.length),word(0)];
    const local=Buffer.concat([dword(0x04034b50),...fields,file,packed]);
    directory.push(Buffer.concat([dword(0x02014b50),word(20),...fields,Buffer.alloc(10),dword(size),file]));
    parts.push(local);size+=local.length;
  }
  const index=Buffer.concat(directory);
  return Buffer.concat([...parts,index,dword(0x06054b50),dword(0),word(entries.length),word(entries.length),dword(index.length),dword(size),word(0)]);
}
module.exports=async(app,base)=>{
  const root=path.resolve(__dirname,"../../frontend");
  const markup=fs.readFileSync(path.join(root,"staff-orders.html"),"utf8").match(/<dialog id="catalogueDialog"[\s\S]*?<\/dialog>/)[0];
  const scripts=["staff-reports","menu-files","menu-bulk","staff-catalogue"];
  app.get("/css/staff-team.css",(req,res)=>res.sendFile(path.join(root,"css/staff-team.css")));
  for(const name of scripts)app.get("/"+name+".js",(req,res)=>res.sendFile(path.join(root,"js",name+".js")));
  app.get("/",(req,res)=>res.send(`<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/css/staff-team.css">
    <button id="catalogueBtn">Menu &amp; gallery</button>${markup}
    <script>const STAFF_API_BASE="/api/staff";function setStaffProfileMenuExpanded(){}
    async function staffFetchJson(url,opts){const r=await fetch(url,opts);const d=await r.json();if(!r.ok)throw Error(d.message);return d;}
    </script>${scripts.map(x=>'<script src="/'+x+'.js"></script>').join("")}`));
  const browser=await chromium.launch({headless:true,channel:"chrome"});
  let p;
  const errors=[];
  try{
    p=await browser.newPage();p.setDefaultTimeout(6500);
    p.on("pageerror",e=>errors.push(e.message));p.on("dialog",d=>d.accept());
    const click=name=>p.getByRole("button",{name,exact:true}).first().click();
    const wait=text=>p.getByText(text,{exact:true}).first().waitFor();
    const fill=(key,val)=>p.locator('[name="'+key+'"]').first().fill(val);
    const layouts=async name=>{
      for(const width of [320,390,768,1366]){
        await p.setViewportSize({width,height:810});
        const delta=await p.locator("#catalogueDialog").evaluate(el=>el.scrollWidth-el.clientWidth);
        assert(delta<2,name+" overflow "+delta+" at "+width);
      }
    };
    const upload=async(name,buffer)=>p.locator('[name="sheet"]').setInputFiles({name,mimeType:"application/octet-stream",buffer:Buffer.from(buffer)});
    const download=async label=>{
      const [d]=await Promise.all([p.waitForEvent("download"),click(label)]);
      return fs.readFileSync(await d.path());
    };
    await p.goto(base);await click("Menu & gallery");await click("Menu items");
    await click("Import menu");
    const header="Item Code,Category,Name,Price,Type,Description,Available";
    assert((await download("Excel template")).length>3000);
    await upload("bad.csv",header+"\nX,Starters,Tea,20,veg,,Yes\nX,Starters,Tea,30,veg,,Yes");
    await p.locator(".mb-errors").waitFor();
    await upload("good.csv",header+'\nM001,Mains,"Dal, yellow",105,veg,,Yes');
    await wait("Import 1 dish");
    const codes=Array.from({length:200},(_,i)=>"M"+String(i+1).padStart(3,"0"));
    const data=[header.split(","),...codes.map((code,i)=>[code,"Kitchen "+i%8,"Dish "+(i+1),i+105,"veg","Hot, fresh","Yes"])];
    const sheet=data.map((cells,i)=>'<row r="'+(i+1)+'">'+cells.map((s,j)=>'<c r="'+String.fromCharCode(65+j)+(i+1)+'" t="'+(j===3&&i?"n":"s")+'"><v>'+(j===3&&i?s:i*7+j)+'</v></c>').join("")+'</row>').join("");
    const file=zip([["xl/workbook.xml","<workbook><sheets><sheet/></sheets></workbook>"],["xl/sharedStrings.xml","<sst>"+data.flat().map(x=>"<si><t>"+x+"</t></si>").join("")+"</sst>"],["xl/worksheets/sheet1.xml","<worksheet><sheetData>"+sheet+"</sheetData></worksheet>"]]);
    const started=Date.now();await upload("dishes.xlsx",file);await wait("Import 200 dishes");
    console.log("Excel preview ms",Date.now()-started);
    await layouts("Import");
    const commit=Date.now();await click("Import 200 dishes");await wait("Match photos");
    console.log("200 dish import and reload ms",Date.now()-commit);
    await click("Export");
    const xlsx=await download("Export Excel"),csv=await download("Export CSV");
    assert(csv.toString().includes('"M001"')&&csv.toString().includes('"Hot, fresh"'));
    await click("Back to menu");await click("Update prices");await click("Use Excel / CSV");
    await upload("again.xlsx",xlsx);await wait("No changed prices.");
    await upload("prices.csv","Item Code,Price\nM001,99.99");
    await wait("Apply prices");await click("Back to menu");
    await click("Match photos");
    const image=await require("sharp")({create:{width:5,height:5,channels:3,background:"#ae7438"}}).png().toBuffer();
    const start=Date.now();
    await p.locator('[name="photos"]').setInputFiles({name:"pictures.zip",mimeType:"application/zip",buffer:zip(codes.map((c,i)=>["photos/"+(i%2?c:"Dish-"+(i+1))+".png",image]))});
    await p.getByText(/200 matched/).waitFor();await layouts("Photos");await click("Upload matched photos");
    await p.getByText("200 photos saved.",{exact:true}).waitFor({timeout:60000});
    console.log("200 ZIP photo matches and WebP writes to test sink ms",Date.now()-start);
    await click("Back to menu");await click("Update prices");
    await click("Select filtered");await fill("amount","10");await click("Preview prices");
    await layouts("Prices");await click("Apply prices");await click("History & undo");await click("Review");
    await wait("Undo price change");await layouts("History");await click("Undo price change");
    await p.getByText(/Previous prices restored/).waitFor();
    await click("History & undo");await wait("Restored");await wait("Undone");assert.deepEqual(errors,[]);
    console.log("16 layouts, CSV, XLSX, 200 price changes and undo verified");
  }catch(e){
    if(p)console.log("Owner UI",await p.locator("#catalogueStatus").innerText({timeout:500}).catch(()=>""),errors);
    throw e;
  }finally{await browser.close();}
};
