"use strict";
const {createHash}=require("node:crypto");
const {check}=require("./pos-cashier");

// Only printable, allowlisted fields cross the station boundary. No raw printer commands.
const clean=(x,n=500)=>String(x??"").replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g," ").trim().slice(0,n);
const digest=x=>createHash("sha256").update(JSON.stringify(x)).digest("hex");
const list=x=>Array.isArray(x)?x:[];
function kitchen(row,previous) {
  if (!row || ["payment_pending","payment_failed","legacy_closed"].includes(row.status)) return null;
  const round=Number(row.seq), cancelled=row.status==="cancelled" || row.stage==="cancelled";
  const table=clean(row.table_number,50), room=clean(row.room_number,50);
  const location=[table && "Table "+table,room && "Room "+room].filter(Boolean).join(" / ");
  const additions=new Set(list(row.qr_additions));
  const lines=list(row.items).filter(x=>x && (round>1 || (!Number(x.orderRoundSequence) &&
    !additions.has(x.qrSubmissionReference))) && x.kitchenStatus!=="cancelled")
    .map(x=>({name:clean(x.name,250),qty:Number(x.qty??x.quantity),note:clean(x.note),
      parts:list(x.comboItems).map(p=>clean(p.quantity??p.qty??1,8)+" x "+clean(p.name,180))}))
    .filter(x=>x.name && x.qty>0 && Number.isFinite(x.qty));
  const cancel=cancelled || (!lines.length && !!previous);
  if(!lines.length && !cancel) return null;
  const ref="KOT-"+row.id+"-"+String(round).padStart(2,"0");
  const note=clean(row.note);
  const source=({staff:"POS",qr:"Table QR",website:"Website",room_service:"Room service"})[row.source]||"POS";
  const stamp=digest([location,lines,note,cancel]);
  const changed=previous && previous.fingerprint!==stamp;
  const kind=cancel?"CANCEL":changed?"REVISED":round>1 || row.order_entry_type==="addon"?"ADD-ON":"KOT";
  const removed=[];
  if(changed && !cancel) {
    const counts=new Map();
    for(const x of lines)counts.set(x.name,(counts.get(x.name)||0)+x.qty);
    for(const old of previous.slip?.items||[]) {
      const left=(counts.get(old.name)||0)-old.qty;
      if(left<0)removed.push("CANCEL "+(-left)+" x "+old.name);
      counts.set(old.name,Math.max(0,left));
    }
  }
  const items=cancel && previous?.slip?.items?.length?previous.slip.items:lines;
  const instructions=cancel?["STOP - DO NOT PREPARE"]:changed?
    ["REPLACES PREVIOUS KOT",...removed,"Correct list below"]:kind==="ADD-ON"?["NEW ITEMS ONLY"]:[];
  return {ticket:ref,orderId:String(row.id),seq:round,fingerprint:stamp,route:"kitchen",kind,
    slip:{items,lines:[kind,ref,location,source,...instructions,"---",
      ...items.flatMap(x=>[x.qty+" x "+x.name,...x.parts.map(p=>" + "+p),x.note && " > "+x.note]),
      "---",note && "Note: "+note, cancel?"CANCELLED":"",ref].filter(Boolean)}};
}
function receipt(row) {
  const bill=row?.snapshot_json;
  check(bill && !bill.provisional && !bill.cancelled && bill.invoiceNumber && bill.totals?.grandTotal!=null,
    "Use View Bill to check the original issued receipt first.");
  const {hotel:h={},totals:t,orderContext:c={}}=bill;
  const money=n=>Number(n).toFixed(2);
  const line=(k,v)=>v!=null && Number(v)!==0?k+"  "+money(v):"";
  const lines=[h.name,h.restaurantName!==h.name && h.restaurantName,...list(h.addressLines),h.phone,
    h.taxId && "GSTIN "+h.taxId,h.fssaiNumber && "FSSAI "+h.fssaiNumber,
    "COUNTER COPY",bill.invoiceNumber,"Order #"+row.order_id,
    new Date(bill.issuedAt||row.issued_at).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"}),
    c.tableNumber && "Table "+c.tableNumber,c.roomNumber && "Room "+c.roomNumber,"---",
    ...list(bill.items).flatMap(i=>[i.name,i.quantity+" x "+money(i.unitRate)+"    "+money(i.amount)]),
    "---",line("Subtotal",t.itemSubtotal),line("Discount",-Math.abs(t.discount||0)),
    line("Coupon",-Math.abs(t.couponDiscount||0)),line("Packaging",t.packagingCharge),
    line("Delivery",t.deliveryCharge),line("Service",t.serviceCharge),
    ...list(t.taxes).map(tax=>line(tax.label,tax.amount)),line("UPI discount",-Math.abs(t.upiDiscount||0)),
    line("Round off",t.roundOff),"TOTAL Rs. "+money(t.grandTotal),bill.format?.messages?.thankYou]
    .filter(Boolean).map(v=>clean(v));
  return {ticket:"Bill-"+row.order_id,orderId:row.order_id,seq:null,route:"counter",kind:"BILL",
    fingerprint:digest(row.id),slip:{lines}};
}
module.exports={digest,kitchen,receipt};
