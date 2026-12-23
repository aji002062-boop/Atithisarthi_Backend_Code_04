"use strict";
const {scope,quote,check,hash,plus}=require("./pos-cashier");
const {prorate}=require("./operations-books");
const {buildTotals}=require("./food-order-bill");

function checkLines(orders,due) {
  const lines=[];
  for(const {id,amount} of due) {
    const row=orders.find(o=>String(o.id)===id);
    const items=row?.items;
    check(Array.isArray(items)&&items.length,"No item details to divide.");
    const tax=buildTotals(row).taxes.reduce((sum,t)=>plus(sum,Math.round(t.amount*100)),0);
    check(tax>=0&&tax<=amount,"Check the tax breakdown first.");
    const values=items.map(item=>{
      const value=Math.round(Number(item.lineTotal??(item.qty*item.price))*100);
      check(Number.isSafeInteger(value)&&value>=0&&Number.isInteger(item.qty)&&item.qty>0&&item.qty<=10000,
        "Some item quantities or prices are unavailable.");
      return value;
    });
    const sum=values.reduce(plus,0);
    check(sum>0,"This order has no item value to divide.");
    let position=0;
    items.forEach((item,i)=>{
      const start=position;
      position=plus(position,values[i]);
      const net=amount-tax;
      const gst=prorate(tax,position,sum)-prorate(tax,start,sum);
      lines.push({order:id,name:String(item.name||item.id).slice(0,160),qty:item.qty,tax:gst,
        amount:prorate(net,position,sum)-prorate(net,start,sum)+gst});
    });
  }
  check(lines.length<=300,"Divide one order at a time.");
  return lines;
}
function distribute(lines,guests) {
  const used=lines.map(()=>0);
  const checks=guests.map(g=>{
    check(g.items.length===lines.length,"The list changed. Refresh the order.");
    const items=[];
    let total=0,tax=0;
    g.items.forEach((qty,i)=>{
      if(!qty)return;
      const l=lines[i],start=used[i];
      used[i]+=qty;
      check(Number.isInteger(qty)&&qty>0&&used[i]<=l.qty,"Assigned quantity exceeds the order.");
      const share=value=>prorate(value,used[i],l.qty)-prorate(value,start,l.qty);
      const gst=share(l.tax),amount=share(l.amount-l.tax)+gst;
      total=plus(total,amount);tax=plus(tax,gst);
      items.push({name:l.name,order:l.order,qty,amount,tax:gst});
    });
    check(total>0,"Assign a payable item to each guest.");
    return {name:g.name,items,total,tax};
  });
  check(lines.every((l,i)=>used[i]===l.qty),"Allocate every item exactly once.");
  return checks;
}
async function checkQuote(db,c,order,family,write=false) {
  const q=await quote(db,c,order,family,write);
  const {rows}=await db.query(`select id,items,totals from public.orders where ${scope} and id=any($4::bigint[])`,
    [...c.keys,q.due.map(r=>r.id)]);
  const lines=checkLines(rows,q.due);
  return {order,family,lines,total:q.total,cashierStamp:q.stamp,stamp:hash([order,family,q.due,lines])};
}
async function split(db,c,d) {
  const q=await checkQuote(db,c,d.order,d.family,true);
  check(q.stamp===d.stamp,"The order changed. Review the new items.");
  const checks=distribute(q.lines,d.guests);
  check(checks.reduce((a,g)=>plus(a,g.total),0)===q.total,"Check total mismatch.");
  return {subject:d.order,details:{order:d.order,family:d.family,stamp:d.stamp,checks,total:q.total}};
}
module.exports={checkLines,distribute,checkQuote,split};
