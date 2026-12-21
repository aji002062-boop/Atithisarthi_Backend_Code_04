"use strict";
// Calendar-day slots in property time. Opening is inclusive, closing is exclusive.
// Keep in sync with the other repository's table reservation implementation.
function tableSchedule(hotel, date, now=new Date()) {
  const {hours,restaurant}=hotel.business||{};
  const cfg=hotel.reservation?.schedule||{};
  const zone=hours?.zone||"Asia/Kolkata";
  const local=Object.fromEntries(new Intl.DateTimeFormat("en-GB",{timeZone:zone,year:"numeric",month:"2-digit",
    day:"2-digit",hourCycle:"h23",hour:"2-digit",minute:"2-digit"}).formatToParts(now).map(p=>[p.type,p.value]));
  const today=local.year+"-"+local.month+"-"+local.day;
  const slots=[], result={today,slots,zone};
  if(hours?.closed||!/^\d{4}-\d{2}-\d{2}$/.test(date)||date<today)return result;
  const day=new Date(date+"T00:00:00Z");
  if(!Number.isFinite(+day)||day.toISOString().slice(0,10)!==date)return result;
  const i=(day.getUTCDay()+6)%7;
  function open(row,time,previous=false){
    if(!row||row.closed)return false;
    if(row.open===row.close)return !previous;
    if(row.open<row.close)return !previous&&time>=row.open&&time<row.close;
    return previous?time<row.close:time>=row.open;
  }
  const minutes=s=>Number(s.slice(0,2))*60+Number(s.slice(3));
  const step=[15,30,60].includes(cfg.interval)?cfg.interval:30;
  const automatic=cfg.mode!=="custom";
  const useHours=automatic && (hours?.week||restaurant?.open);
  const start=useHours?0:automatic?1080:minutes(cfg.start);
  const end=useHours?1439:automatic?1320:minutes(cfg.end);
  const pad=n=>String(n).padStart(2,"0");
  for(let m=0;m<1440;m++){
    if(start<=end ? (m<start||m>end) : (m<start&&m>end)) continue;
    if((m-start+1440)%step)continue;
    const h=Math.floor(m/60),clock=pad(h)+":"+pad(m%60);
    if(date===today && clock<=local.hour+":"+local.minute)continue;
    if(hours?.week&&!open(hours.week[i],clock)&&!open(hours.week[(i+6)%7],clock,true))continue;
    if(restaurant?.open&&!open(restaurant,clock)&&!open(restaurant,clock,true))continue;
    slots.push((h%12||12)+":"+pad(m%60)+(h<12?" AM":" PM"));
  }
  return result;
}
async function reservationPolicy(db,slug,input,now){
  const {data,error}=await db.from("hotel_profiles").select("theme,reservation").eq("hotel_slug",slug).maybeSingle();
  if(error||!data)throw error||new Error("Reservation profile missing");
  const reservation=data.reservation||{};
  if(data.theme?.business?.hours?.closed)return "New reservations are temporarily paused.";
  const {slots}=tableSchedule({business:data.theme?.business,reservation},input.date,now);
  if(!slots.includes(input.time))return "This time is unavailable. Choose another date or time.";
  if(reservation.guestGroups?.length&&!reservation.guestGroups.includes(String(input.guests)))return "Select an available group size.";
  if(input.occasion&&reservation.occasions?.length&&!reservation.occasions.includes(input.occasion))return "Select an available occasion.";
  return null;
}
module.exports={reservationPolicy,tableSchedule};
