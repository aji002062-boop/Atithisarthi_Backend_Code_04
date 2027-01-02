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
// The fiscal copy uses the immutable issue, never today's editable profile.
// Reserve the signature space for a real signature. A typed name is not a DSC.
function drawTaxInvoice(data,{rect,rule,text,block}) {
  const {states,check}=require("./subscription-gst");
  check(data);
  const {supplier:s,recipient:b,taxes,serial}=data.gst;
  const state=d=>d.state+" / "+states[d.state];
  const money=n=>"INR "+(n/100).toLocaleString("en-IN",{minimumFractionDigits:2,maximumFractionDigits:2});
  const mutedText=(v,x,y,w)=>text(v,x,y,w,9,700,muted);
  const preview=data.preview===true, rehearsal=data.rehearsal===true;
  rect(0,0,596,8,teal,0);
  text("ServeHotels",40,53,170,17,700,teal);
  text(preview?"PREVIEW  /  NOT FOR TAX USE":data.duplicate?"DUPLICATE FOR SUPPLIER":"ORIGINAL FOR RECIPIENT",215,51,340,10,700,preview?"#944700":teal,true);
  rule(71);
  text(rehearsal?"QA tax invoice":preview?"Tax invoice preview":"Tax invoice",40,111,310,25,700);
  if(rehearsal)text("TEST ONLY / VOID / NOT FOR TAX USE",40,131,287,10,700,"#99421a");
  text(preview?"UNNUMBERED":serial,342,98,213,15,700,teal,true);
  text((preview?"Preview date  ":"Invoice date  ")+date(data.issued)+" IST",320,120,235,10,400,muted,true);
  function identity(p,x,title){
    rect(x,143,252,173,"#f2f7f5");
    mutedText(title,x+12,164,228);
    block(p.name,x+12,185,228,11,2,700);
    block(p.address,x+12,222,228,9.5,3);
    text(state(p)+"  /  "+p.pin,x+12,268,228,9.5);
    text(p.gstin?"GSTIN  "+(rehearsal?p.gstin.slice(0,2)+"XXXXXXXXXXXXX":p.gstin):"Unregistered recipient",x+12,287,228,10,700,teal);
    if(p.email)text(p.email,x+12,303,228,9,400,muted);
  }
  identity(s,40,"SUPPLIER");
  identity(b,303,"BILL TO  /  SERVICE RECIPIENT");
  mutedText("PLACE OF SUPPLY",40,342,170);
  text(state(b),40,361,302,11,700);
  mutedText("REVERSE CHARGE",360,342,180);
  text("No",360,361,175,11,700);
  rect(40,383,515,32,teal);
  text("Description of service",52,403,245,10,700,"white");
  text("SAC",314,403,75,10,700,"white");
  text("Taxable value",398,403,145,10,700,"white",true);
  text("ServeHotels software subscription",52,438,243,11,700);
  text(s.sac,314,438,75,11);
  text(money(data.net),391,438,152,11,700,ink,true);
  text(data.plan+" / "+label(data.interval),52,456,280,10,400,muted);
  text(preview?"Illustration only. No service period booked.":"Service period   "+date(data.start)+" to "+date(data.end),52,474,315,9.5,400,muted);
  rule(492);
  mutedText("TAX TREATMENT",40,519,205);
  text(s.state===b.state?"Intra-state":"Inter-state",40,539,195,11,700);
  text("GST rate  "+s.rateBps/100+"%",40,557,205,10);
  function amount(title,value,y){
    text(title,277,y,106,10.5);
    text(money(value),387,y,156,10.5,700,ink,true);
  }
  amount("Taxable value",data.net,519);
  let y=542;
  for(const k of ["cgst","sgst","utgst","igst"])if(Object.hasOwn(taxes,k)){
    amount(k.toUpperCase()+"  "+s.rateBps/(k==="igst"?100:200)+"%",taxes[k],y);y+=23;
  }
  rect(264,582,291,45,pale);
  text("Invoice total",277,610,100,12,700,teal);
  text(money(data.total),381,610,162,14,700,teal,true);
  mutedText(rehearsal?"TEST / VOID":preview?"PREVIEW ONLY":"PAYMENT RECORD",40,603,204);
  text(preview||rehearsal?"No payment or tax document issued":label(data.method)+" / ending "+data.reference,40,622,211,10,700);
  rule(652);
  if(preview){
    text(data.example?"FICTIONAL DATA  /  SAMPLE":"ESTIMATE  /  NOT ISSUED",40,681,243,11,700,"#944700");
    block("This preview has no invoice number and cannot be used to claim input tax credit.",40,704,228,10,3,400,muted);
  }else{
    mutedText(rehearsal?"ROLLED BACK":"SUBSCRIPTION RECEIPT",40,681,222);
    text(rehearsal?"No receipt or fiscal number retained.":data.number,40,702,242,9);
    block(rehearsal?"Fictional test only. Do not sign, send to a client or claim input tax credit.":"The original invoice total is preserved. Any subsequent adjustment is separate.",40,726,225,9,3,400,muted);
  }
  text("For "+s.name,306,681,249,10,700,ink,true);
  rect(353,732,202,1,line,0);
  text(s.signatory,306,750,249,10,700,ink,true);
  text("Authorised signatory",306,765,249,9,400,muted,true);
  rule(785);
  text(rehearsal?"TEST ONLY / VOID":preview?"PREVIEW ONLY":"ServeHotels   /   SaaS billing",40,807,325,9,700,muted);
  text("1  /  1",462,807,93,9,700,muted,true);
}

async function render(data) {
  const invoice=data.kind==="invoice";
  const title=data.rehearsal?"QA ONLY - VOID":data.gst?(data.preview?"Invoice preview":"Tax invoice"):invoice?"Subscription invoice":"Client handover";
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
  if(data.gst){
    drawTaxInvoice(data,{rect,rule,text,block});
    doc.end();
    return bytes;
  }
  rect(0,0,596,8,teal,0);
  rect(40,37,32,32,teal);text("S",50,60,18,20,700,"white");
  text("ServeHotels",82,60,296,19,700,teal);
  text("SERVEHOTELS.XYZ",350,56,205,10,700,muted,true);
  rule(89);text(title,40,138,367,26,700);
  const test=invoice&&(!data.paid||data.rehearsal);
  rect(414,112,141,30,test?"#fff1d6":pale);
  text(invoice?(test?"TEST / NO PAYMENT":"PAYMENT RECEIVED"):"OWNER COPY",422,131,123,10,700,test?"#90470d":teal,true);
  if(invoice) {
    const money=value=>{
      if(!Number.isSafeInteger(value)||value<0||!/^[A-Z]{3}$/.test(data.currency))throw Error("Invalid invoice amount");
      return data.currency+" "+(value/100).toLocaleString("en-IN",{minimumFractionDigits:2,maximumFractionDigits:2});
    };
    if(data.net+data.tax!==data.total||data.credit>data.total)throw Error("Inconsistent invoice");
    text(data.rehearsal?"Subscription receipt preview · No invoice issued":"Invoice "+data.number,40,164,351,10,400,muted);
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
    text(test?"Simulation only":label(data.method)+" / ending "+(data.reference||"—"),40,478,203,11,700);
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
    block(test?"Test document only. No funds were collected. Do not use this copy as proof of payment.":"Payment was recorded by the platform administrator. No payment is due on this receipt.",40,675,508,11,2,700,teal);
    block(data.rehearsal?"QA ONLY - VOID. The subscription and receipt were rolled back. This copy is not a GST tax invoice.":"Service dates and amounts come from the original subscription record. The business name reflects the current account. This copy is not a GST tax invoice.",40,724,500,10,3,400,muted);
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
