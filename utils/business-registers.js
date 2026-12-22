"use strict";

const { normalizeStaffReportTimeZone, getZonedDateKey, addCalendarDays, getZonedDayStart } = require("./staff-order-trend");

// Calendar keys go to the PMS. Food sales use the corresponding instants
// in the same reporting timezone as the cashier's business day.
function reportPeriod(query, now = new Date(), zone = process.env.APP_TIMEZONE) {
  const timeZone = normalizeStaffReportTimeZone(zone);
  const today = getZonedDateKey(now, timeZone);
  const first = today.slice(0, 7) + "-01";
  let start = first, end = addCalendarDays(today, 1);
  let range = String(query.range || "month").trim().toLowerCase(), label;
  const valid = s => /^20\d\d-\d\d-\d\d$|^2100-\d\d-\d\d$/.test(s) && addCalendarDays(s, 0) === s;
  switch (range) {
    case "today": label = "Today"; start = today; break;
    case "yesterday": label = "Yesterday"; end = today; start = addCalendarDays(end,-1); break;
    case "week": label = "Last 7 days"; start = addCalendarDays(today,-6); break;
    case "last_month": label = "Last month"; end = first; start = addCalendarDays(end,-1).slice(0,7)+"-01"; break;
    case "all": label = "All time"; start = end = ""; break;
    case "custom": {
      start = String(query.fromDate || query.from_date || "");
      const last = String(query.toDate || query.to_date || "");
      if (!valid(start) || !valid(last) || last < start) return {ok:false,message:"Choose valid dates in chronological order."};
      label = "Custom range"; end = addCalendarDays(last,1);
      break;
    }
    case "month":
      label = "Current month";
      if (query.year != null || query.month != null) {
        const month = String(query.year) + "-" + String(query.month).padStart(2, "0");
        if (!valid(month+"-01")) return {ok:false,message:"Choose a valid month."};
        start = month+"-01"; label = month;
        end = addCalendarDays(start,32).slice(0,7)+"-01";
      }
      break;
    default: return {ok:false,message:"Choose a valid report period."};
  }
  return {ok:true, range, label, timeZone, from:start, to:end,
    fromDate:start ? getZonedDayStart(start,timeZone) : null,
    toDate:end ? getZonedDayStart(end,timeZone) : null, generatedAt:now.toISOString()};
}

function dayKey(timeZone) {
  const fmt = new Intl.DateTimeFormat("sv-SE",{timeZone,year:"numeric",month:"2-digit",day:"2-digit"});
  return value => value && Number.isFinite(+new Date(value)) ? fmt.format(new Date(value)) : "";
}

const cents = value => Math.round((Number(value)||0)*100);
// Allocate whole paise to the same nights for any date filter. The remainder
// belongs to the first nights, just as it does in the daily register.
function stayAmounts({booking, paidPayments, refundedPayments, paidAmount, overlapNights, totalNights, fromDate}) {
  const total = Math.max(0,cents(booking.total_amount));
  const credit = Math.max(0,cents(refundedPayments));
  // A returned overpayment is a cash movement, not a reduction of the stay.
  // Limit this to actual receipts in the ledger, never a booking paid flag.
  const returned = Math.min(credit,Math.max(0,cents(paidPayments)-total));
  const refund = Math.min(total,credit-returned);
  const net = total-refund;
  const paid = Math.min(net,Math.max(0,cents(paidAmount)));
  const start = Math.min(totalNights,Math.max(0,Math.round(
    (Date.parse(fromDate)-Date.parse(booking.check_in_date))/86400000
  ) || 0));
  const end = Math.min(totalNights,start+overlapNights);
  const share = value => {
    const remainder = value%totalNights;
    return Math.floor(value/totalNights)*(end-start) + Math.min(end,remainder)-Math.min(start,remainder);
  };
  const revenue = share(net), reduction = share(refund), applied = share(paid);
  return {
    gross:(revenue+reduction)/100, refund:reduction/100, net:revenue/100,
    returnedAdvance:share(returned)/100, paid:applied/100, due:(revenue-applied)/100,
    advance:share(Math.min(total,Math.max(0,cents(booking.advance_paid))))/100,
    tax:share(cents(booking.tax_amount))/100, discount:share(cents(booking.discount_amount))/100
  };
}

function dailyFood(register) {
  const groups = new Map();
  const keys = ["gross","discount","tax","refund","net","paid","due"];
  for (const row of register) {
    const line = groups.get(row.date) || {date:row.date,orders:0,cancelled:0};
    if (row.status === "cancelled") line.cancelled++;
    else {
      line.orders++;
      for (const key of keys) line[key]=(line[key]||0)+cents(row[key]);
    }
    groups.set(row.date,line);
  }
  return [...groups.values()].sort((a,b)=>a.date.localeCompare(b.date)).map(line=>{
    for (const key of keys) line[key]=(line[key]||0)/100;
    return {...line,revenue:line.net,paidRevenue:line.paid};
  });
}

// A difference map avoids expanding each booking into thousands of nights.
// Round the allocated amount once per stay and distribute the residual paise.
function dailyRooms(stays, range, rooms) {
  if (range.totalDays > 3660) return null;
  const offset = date => Math.round((Date.parse(date)-Date.parse(range.fromDate))/86400000);
  const delta = Array.from({length:range.totalDays+1},()=>({sold:0,inHouse:0,net:0}));
  for (const stay of stays) {
    if (!stay.periodNights) continue;
    const a = Math.max(0, offset(stay.checkInDate)), b = Math.min(range.totalDays,offset(stay.checkOutDate));
    if (!(b>a)) continue;
    delta[a].sold++; delta[b].sold--;
    if (["checked_in","checked_out"].includes(stay.status)) {
      delta[a].inHouse++; delta[b].inHouse--;
    }
    const total = cents(stay.net), each = Math.floor(total/(b-a)), extra = total-each*(b-a);
    delta[a].net+=each; delta[b].net-=each;
    if (extra) { delta[a].net++; delta[a+extra].net--; }
  }
  let sold=0,inHouse=0,net=0;
  return delta.slice(0,-1).map((d,index)=>{
    sold+=d.sold; inHouse+=d.inHouse; net+=d.net;
    return {date:addCalendarDays(range.fromDate,index),rooms,sold,inHouse,net:net/100,
      occupancy:rooms ? sold*100/rooms : null, adr:sold ? net/100/sold : null, revpar:rooms ? net/100/rooms : null};
  });
}
module.exports={reportPeriod,dayKey,dailyFood,dailyRooms,stayAmounts};
