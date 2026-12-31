"use strict";
const PDFDocument=require("pdfkit");
const QR=require("qrcode");

const ink="#172e29", muted="#536964", teal="#075847", pale="#e9f6f0", line="#d7e4de";
const label=x=>String(x||"").replaceAll("_"," ").replace(/\b[a-z]/g,c=>c.toUpperCase());
function date(value) {
  return value?new Intl.DateTimeFormat("en-GB",{timeZone:"Asia/Kolkata",day:"2-digit",month:"short",year:"numeric"}).format(new Date(value)):"Not assigned";
}
function links(data) {
  const urls=[];
  if(data.access===true && /^[a-z0-9](?:[a-z0-9-]{0,118}[a-z0-9])?$/.test(data.slug||""))
    urls.push(["Staff sign-in","https://www.servehotels.xyz/staff-orders?hotel="+data.slug]);
  const safeHost=typeof data.site==="string" && data.site.length<=253 &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(data.site);
  if(data.access===true && safeHost) {
    const base="https://"+data.site;
    urls.push(["Guest website",base+"/"]);
    if(data.pos===true && ["restaurant","hotel_restaurant"].includes(data.type))urls.push(["Menu",base+"/menu"]);
    if(data.pms===true && ["hotel","hotel_restaurant"].includes(data.type))urls.push(["Rooms",base+"/rooms"]);
  }
  return urls;
}
async function render(data) {
  const invoice=data.kind==="invoice";
  const title=invoice?"Subscription invoice":"Client handover";
  const urls=invoice?[]:links(data);
  const qrs=await Promise.all(urls.map(([,url])=>QR.toBuffer(url,{margin:3,width:360,errorCorrectionLevel:"M"})));
  const doc=new PDFDocument({size:"A4",margin:0,info:{Title:title,Author:"ServeHotels"}});
  const chunks=[],bytes=new Promise((resolve,reject)=>{
    doc.on("data",chunk=>chunks.push(chunk));doc.on("end",()=>resolve(Buffer.concat(chunks)));doc.on("error",reject);
  });
  for(const face of ["latin","devanagari"])for(const weight of [400,700]){
    const id=face+weight;
    doc.registerFont(id,require.resolve("@fontsource/noto-sans-devanagari/files/noto-sans-devanagari-"+face+"-"+weight+"-normal.woff"));
  }
  const rect=(x,y,w,h,color,r=8)=>doc.roundedRect(x,y,w,h,r).fill(color);
  const rule=y=>doc.moveTo(40,y).lineTo(555,y).lineWidth(0.8).stroke(line);
  // Shape Devanagari as a complete run. Keep financial figures on one line.
  function text(str,x,y,w,size=11,weight=400,color=ink,right=false) {
    const parts=String(str??"").replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g," ").normalize("NFC")
      .match(/[\u0900-\u097f\u200c\u200d₹]+|[^\u0900-\u097f\u200c\u200d₹]+/gu)||[];
    const face=s=>(/^[\u0900-\u097f\u200c\u200d₹]/u.test(s)?"devanagari":"latin")+weight;
    const width=(s,z)=>doc.font(face(s)).fontSize(z).widthOfString(s);
    const initial=parts.reduce((n,s)=>n+width(s,size),0);
    const z=initial>w?size*w/initial:size;
    let left=x+(right?w-Math.min(w,initial):0);
    for(const s of parts){
      doc.font(face(s)).fontSize(z).fillColor(color).text(s,left,y,{lineBreak:false,baseline:"alphabetic"});
      left+=width(s,z);
    }
  }
  function block(value,x,y,width,size=11,maxLines=2,weight=400,color=ink){
    const words=String(value||"").trim().split(/\s+/);
    let row="",index=0;
    for(const word of words){
      const joined=row?row+" "+word:word;
      if(row && index<maxLines-1 && doc.font("latin"+weight).fontSize(size).widthOfString(joined)>width){
        text(row,x,y+index*(size+5),width,size,weight,color);index++;row=word;
      }else row=joined;
    }
    text(row,x,y+index*(size+5),width,size,weight,color);
  }
  rect(0,0,596,8,teal,0);
  rect(40,37,32,32,teal);text("S",50,60,18,20,700,"white");
  text("ServeHotels",82,60,296,19,700,teal);
  text("SERVEHOTELS.XYZ",350,56,205,10,700,muted,true);
  rule(89);text(title,40,138,367,26,700);
  rect(414,112,141,30,invoice&&!data.paid?"#fff1d6":pale);
  text(invoice?(data.paid?"PAYMENT RECEIVED":"TEST / NO PAYMENT"):"OWNER COPY",422,131,123,10,700,invoice&&!data.paid?"#90470d":teal,true);
  if(invoice) {
    const money=value=>{
      if(!Number.isSafeInteger(value)||value<0||!/^[A-Z]{3}$/.test(data.currency))throw Error("Invalid invoice amount");
      return data.currency+" "+(value/100).toLocaleString("en-IN",{minimumFractionDigits:2,maximumFractionDigits:2});
    };
    if(data.net+data.tax!==data.total||data.credit>data.total)throw Error("Inconsistent invoice");
    text("Invoice "+data.number,40,164,351,10,400,muted);
    text(date(data.issued)+" IST",395,164,160,10,400,muted,true);
    rect(40,192,515,98,"#f4f7f5");
    text("BUSINESS",55,216,245,9,700,muted);
    block(data.business,55,241,258,14,3,700);
    text("SERVICE PERIOD",332,216,210,9,700,muted);
    text(date(data.start)+" to "+date(data.end),332,241,210,11,700);
    text("India Standard Time",332,262,210,10,400,muted);
    rect(40,320,515,36,teal);
    text("Subscription",54,343,246,10,700,"white");text("Term",307,343,78,10,700,"white");
    text("Base amount",385,343,156,10,700,"white",true);
    block(data.plan||"ServeHotels subscription",54,381,240,12,2,700);
    text(label(data.interval),307,381,78,11);
    text(money(data.net),385,381,156,11,700,ink,true);
    rule(421);
    text("RECEIPT",40,454,178,9,700,muted);
    text(data.paid?label(data.method)+" / ending "+(data.reference||"—"):"Simulation only",40,478,203,11,700);
    text("Subtotal",274,454,107);text(money(data.net),380,454,162,11,400,ink,true);
    text(data.taxBps==null?"Tax":"Tax ("+Number(data.taxBps)/100+"%)",274,482,107);
    text(money(data.tax),380,482,162,11,400,ink,true);
    rect(260,502,295,54,pale);
    text("Invoice total",274,535,106,12,700,teal);text(money(data.total),380,535,162,15,700,teal,true);
    if(data.credit){
      text("Later credits",274,588,105);text(money(data.credit),380,588,162,11,400,ink,true);
      text("After credits",274,613,105,11,700);text(money(data.total-data.credit),380,613,162,11,700,ink,true);
    }
    rule(644);
    block(data.paid?"Payment was recorded by the platform administrator. No payment is due on this receipt.":"Test document only. No funds were collected. Do not use this copy as proof of payment.",40,675,508,11,2,700,teal);
    block("Service dates and amounts come from the original subscription record. The business name reflects the current account. This copy is not a GST tax invoice.",40,724,500,10,3,400,muted);
  } else {
    block(data.business,40,176,512,17,3,700,teal);
    rect(40,232,515,72,"#f4f7f5");
    [["PLAN",data.plan||"Unassigned",55,197],["STATUS",label(data.status)||"Unassigned",269,122],["TERM ENDS",date(data.end),410,130]].forEach(([name,value,x,w])=>{
      text(name,x,255,w,9,700,muted);text(value,x,282,w,12,700);
    });
    text("Access links",40,340,202,16,700);
    text(urls.length>1?"Public website available":"Public website link withheld",254,339,299,10,700,muted,true);
    if(!urls.length)block("No sign-in links issued. Ask the platform administrator to check access and plan status before sharing this handover.",40,383,510,12,3,400,muted);
    urls.forEach(([name,url],i)=>{
      const x=40+(i%2)*263,y=359+Math.floor(i/2)*122;
      rect(x,y,251,110,pale);
      doc.image(qrs[i],x+9,y+12,{width:85});
      text(name,x+103,y+40,138,12,700,teal);
      text("Scan or tap to open",x+103,y+65,137,10,400,ink);
      text(new URL(url).hostname,x+103,y+84,139,8,400,muted);
      doc.link(x,y,251,110,url);
    });
    rule(615);
    text("Before the first shift",40,650,500,15,700);
    const notes=urls.length?[
      "Sign in with your own PIN. Keep it separate from this document.",
      "Check staff access, business hours and billing details with your team.",
      urls.length>1?"Test the guest links on a phone before sharing them.":"Ask your administrator before publishing the guest website."
    ]:["Complete account setup with your administrator, then download a fresh copy."];
    notes.forEach((s,i)=>{text("0"+(i+1),40,681+27*i,24,10,700,teal);text(s,69,681+27*i,484,10.5);});
  }
  rule(778);
  text("ServeHotels   /   "+date(data.issued)+" IST",40,803,390,9,400,muted);
  text("1  /  1",460,803,95,9,700,muted,true);
  doc.end();
  return bytes;
}
module.exports={render,links};
