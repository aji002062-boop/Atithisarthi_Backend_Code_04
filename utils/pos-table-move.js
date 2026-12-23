"use strict";
const {scope,check,hash}=require("./pos-cashier");
const open="public.is_dine_in_order_open(status,kitchen_status,payment_status,billing_status)";
const key=v=>v.trim().toLowerCase();

async function floor(db,c,selected=null) {
  const args=selected?[...c.keys,selected.map(key)]:c.keys;
  const filter=col=>selected?` and lower(btrim(${col}))=any($4::text[])`:"";
  const tables=(await db.query(`select id::text,table_code code,row_version from public.restaurant_tables
    where ${scope} and operational_status='active' and is_active ${filter("table_code")}
    order by table_code ${selected?"for update":""}`,args)).rows;
  const {rows}=await db.query(`select id::text,table_number,restaurant_table_id,parent_order_id,order_version,addon_sequence,
    order_source='staff' and payment_status='unpaid' and paid_at is null and billing_status='not_billed'
    and billed_at is null and bill_number is null and payment_gateway is null and gateway_order_id is null
    and gateway_payment_id is null and payment_verified_at is null and status in ('new','confirmed','preparing','completed')
    and not exists(select from public.qr_order_submissions q where q.tenant_id=o.tenant_id and q.property_id=o.property_id
      and q.hotel_slug=o.hotel_slug and q.order_id=o.id::text)
    and not exists(select from public.food_order_bill_snapshots b where b.tenant_id=o.tenant_id and b.property_id=o.property_id
      and b.hotel_slug=o.hotel_slug and b.order_id=o.id::text) eligible
    from public.orders o where ${scope} and order_type='dine-in' and ${open} ${filter("table_number")}
    order by o.id ${selected?"for update of o":""}`,args);
  return tables.map(t=>{
    const list=rows.filter(o=>o.table_number&&key(o.table_number)===key(t.code));
    const roots=list.filter(o=>!o.parent_order_id),order=roots[0]?.id||null;
    const valid=list.length===0||roots.length===1&&list.every(o=>o.eligible&&
      String(o.restaurant_table_id)===t.id&&(!o.parent_order_id||o.parent_order_id===order));
    return {code:t.code,order,valid,version:hash([t,list]),...(selected?{list,id:t.id}:{})};
  });
}
async function move(db,c,d) {
  check(key(d.from)!==key(d.to),"Choose two different tables.");
  // Same namespace as the active-root guard. Acquire both in a stable order.
  for(const code of [key(d.from),key(d.to)].sort()) {
    await db.query("select pg_advisory_xact_lock(hashtext(lower(btrim($1))),hashtext($2))",[c.keys[2],code]);
  }
  const tables=await floor(db,c,[d.from,d.to]);
  const a=tables.find(t=>t.code===d.from),b=tables.find(t=>t.code===d.to);
  check(tables.length===2&&a?.valid&&b?.valid&&a.order===d.source&&b.order===d.target&&
    a.version.slice(0,32)+b.version.slice(0,32)===d.stamp,"The tables changed or are locked. Refresh first.");
  const roots=[a.order,b.order].filter(Boolean);
  const children=(await db.query(`select id::text from public.orders where ${scope} and
    parent_order_id=any($4::text[]) order by id for update`,[...c.keys,roots])).rows;
  check(children.every(r=>[...a.list,...b.list].some(o=>o.id===r.id)),"A related ticket is already closed or belongs to a different table.");
  let seq=Math.max(0,...b.list.map(o=>Number(o.addon_sequence||0)));
  for(const o of a.list) {
    const params=[...c.keys,o.id,b.code,b.id];
    let changes="";
    if(b.order) {
      params.push(b.order,++seq,"#"+b.order+"-"+suffix(seq));
      changes=`,parent_order_id=$7,order_group_id=$7,order_entry_type='add_on',addon_sequence=$8,order_sequence_label=$9`;
    }
    const r=await db.query(`update public.orders set table_number=$5,restaurant_table_id=$6,
      order_version=coalesce(order_version,1)+1 ${changes} where ${scope} and id=$4`,params);
    check(r.rowCount===1,"An order changed. Refresh both tables.");
  }
  if(b.order) await db.query(`update public.orders set order_version=coalesce(order_version,1)+1
    where ${scope} and id=$4`,[...c.keys,b.order]);
  return {subject:d.source,details:{...d,moved:a.list.map(o=>o.id)}};
}
function suffix(n) {
  let out="";
  while(n){n--;out=String.fromCharCode(65+n%26)+out;n=Math.floor(n/26);}
  return out;
}
module.exports={floor,move};
