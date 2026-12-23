"use strict";
const {scope,plus,hash,check}=require("./pos-cashier");
const {client}=require("./folio-documents");
const {buildLiveBill,buildPayloadHash,loadBillSource}=require("./room-checkout-bill");
const {settleTask6RoomCheckout}=require("./task6-room-checkout-finalizer");
const {randomUUID}=require("node:crypto");
const amount=n=>Math.round(Number(n)*100);
const sum=rows=>rows.reduce((n,p)=>plus(n,p.amount),0);

// A direct bill keeps the receivable and original tax basis on the stay.
// The zero settlement links the immutable room bill, never a cash payment.
// The standard checked_out trigger releases the stay and queues turnover.
async function directBill(db,c,d,id,source,credit){
  const b=source.booking,now=new Date().toISOString();
  check(b.booking_status==="checked_in"&&amount(b.balance_amount)===sum(credit)&&!source.receipt,
    "Booking balance changed. Recheck the company shares.");
  check(!source.summary.foodCharges.outstandingChargeToRoomAmount,"Settle outstanding room food before company checkout.");
  const result=await db.query(`update public.room_bookings set booking_status='checked_out',
    checked_out_at=$5,updated_at=clock_timestamp() where ${scope} and id=$4 and booking_status='checked_in'
    returning id`,[...c.keys,d.booking,now]);
  check(result.rowCount===1,"Stay already closed.");
  const {rows:[receipt]}=await db.query(`insert into public.room_checkout_receipts
    (tenant_id,property_id,hotel_slug,booking_id,idempotency_key,request_fingerprint,
     amount,room_amount,food_amount,currency,payment_method,payment_status,notes,created_by_user_id,created_by_role,paid_at,updated_at)
    values($1,$2,$3,$4,$5,$6,0,0,0,'INR','company_account','paid','Zero guest settlement. Balance transferred to company ledger.',$7,'owner',$8,$8)
    returning id`,[...c.keys,d.booking,"folio:"+id,hash([id,d,credit]),c.actor,now]);
  const bill=await buildLiveBill({...source,booking:{...b,booking_status:"checked_out",checked_out_at:now}},
    {id:c.actor,role:"owner",displayName:c.name});
  check(amount(bill.totals.balance)===sum(credit)&&!bill.provisional,"Invoice and company transfer disagree.");
  bill.companyCredit={amount:bill.totals.balance,accounts:credit.map(x=>({name:x.name,statement:x.statement,amount:x.amount/100}))};
  bill.paymentStatus="on_account";
  const digest=buildPayloadHash(bill);
  const {rows:[snapshot]}=await db.query(`insert into public.room_checkout_bill_snapshots
    (tenant_id,property_id,hotel_slug,booking_id,checkout_receipt_id,folio_number,invoice_number,
     snapshot_version,template_version,snapshot_json,payload_hash,issued_by,issued_by_role,issued_at)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'owner',$13) returning id,invoice_number`,
    [...c.keys,d.booking,receipt.id,bill.folioNumber,"DB-"+receipt.id,bill.snapshotVersion,bill.templateVersion,bill,digest,c.actor,now]);
  await db.query(`insert into public.room_checkout_bill_audit
    (tenant_id,property_id,hotel_slug,booking_id,snapshot_id,actor_id,actor_role,action,format_version,details_json)
    values($1,$2,$3,$4,$5,$6,'owner','bill_issued',$7,$8)`,
    [...c.keys,d.booking,snapshot.id,c.actor,bill.templateVersion,{payloadHash:digest,companyCredit:sum(credit)}]);
  return snapshot.invoice_number;
}

async function checkout(db,c,m,d,id,{receive,creditCheck}){
  check(c.owner&&c.canCheckout,"Combined room checkout is not enabled.",403);
  const s=m.stays.find(b=>b.id===d.booking);
  check(s?.status==="checked_in"&&d.stamp===m.version,"Refresh the in-house stay.");
  const lines=m.lines.filter(l=>l.booking===s.id);
  check(!lines.some(l=>l.changed||l.conflict||l.status==="received"),"Review changed charges and return laundry before checkout.");
  const company=new Set(m.companies.map(x=>x.id));
  const take=[],credit=[];
  for(const l of lines)for(const p of l.parts)if(p.due){
    if(d.onAccount&&company.has(p.payer)){
      check(p.statement,"Issue the company statement before transferring credit.");
      credit.push({payer:p.payer,name:p.name,key:p.key,statement:p.statement,amount:p.due,kind:l.kind});
    }else take.push({key:p.key,amount:p.due});
  }
  if(d.onAccount){check(credit.length,"Assign an unpaid charge to the company first.");creditCheck(m);}
  check(d.deferred===sum(credit),"Review transferred credit.");
  const roomCredit=credit.filter(p=>p.kind==="Room");
  // Locks are held in the same tenant transaction as the journal and bills.
  await db.query(`select id from public.orders where ${scope} and room_booking_id=$4
    and room_service_charge_to_room order by id for update`,[...c.keys,s.id]);
  const supabaseClient=client(db,c);
  const load=()=>loadBillSource({supabaseClient,hotelSlug:c.keys[2],bookingId:s.id});
  let source=await load();
  const food=amount(source.summary.foodCharges.outstandingChargeToRoomAmount);
  check(!food||c.food,"Food billing is unavailable.");
  check(d.amount===plus(sum(take),food),"Balance changed. Review the current checkout.");
  check(!d.amount||d.reference.length>0&&d.reference.length<=90,"Enter a unique collection reference.");
  check(!roomCredit.length||!food,"Settle room food before deferring the room charge.");
  const reference=d.reference;
  const ledger=take.length?await receive(db,c,m,{lines:take,stamp:d.stamp,reference,method:d.method},id):
    {lines:[],method:d.method,reference,total:0};
  if(take.some(x=>x.key.startsWith("room:")))source=await load();
  let number;
  if(roomCredit.length){
    number=await directBill(db,c,d,id,source,roomCredit);
  }else{
    // The room component was just posted by receive(). Only open POS items
    // remain for the ordinary atomic checkout and its invoice sequence.
    const result=await settleTask6RoomCheckout({supabaseClient,hotelSlug:c.keys[2],bookingId:s.id,
      amount:food/100,paymentMethod:d.method,transactionId:food?reference:null,currency:"INR",
      actorUserId:c.actor,actorRole:"owner",actorDisplayName:c.name,idempotencyKey:"folio:"+id,notes:"Folio checkout"});
    check(result.ok,result.message||"Room settlement failed.");
    number=result.checkoutBill.invoiceNumber;
  }
  if(food){
    ledger.lines.push({kind:"Room food",ref:s.room,payer:s.guest,key:"food:"+s.id,amount:food});
    ledger.total=plus(ledger.total,food);
  }
  if(d.amount){
    check(ledger.total===d.amount,"Collection total changed.");
    await db.query(`insert into public.stay_folio_events
      (tenant_id,property_id,hotel_slug,id,actor_id,actor_name,kind,subject,fingerprint,details)
      values($1,$2,$3,$4,$5,$6,'receipt',$7,$8,$9)`,[...c.keys,randomUUID(),c.actor,c.name||"Owner",reference,hash([id,ledger]),ledger]);
  }
  return {booking:s.id,credit,amount:d.amount,reference:d.amount?reference:"",number,deferred:d.deferred};
}
module.exports={checkout};
