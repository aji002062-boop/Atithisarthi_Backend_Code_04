"use strict";

const days=["Mon","Tue","Wed","Thu","Fri","Sat","Sun"];
function during(row,clock,previous=false){
  if(!row||row.closed)return false;
  if(row.open===row.close)return !previous;
  if(row.open<row.close)return !previous&&clock>=row.open&&clock<row.close;
  return previous?clock<row.close:clock>=row.open;
}
function accepting(theme={},date=new Date()){
  const {hours,restaurant}=theme?.business||{};
  if(hours?.closed || restaurant?.accepting===false)return false;
  const zone=hours?.zone||"Asia/Kolkata";
  const parts=new Intl.DateTimeFormat("en-GB",{timeZone:zone,weekday:"short",hour:"2-digit",
    minute:"2-digit",hourCycle:"h23"}).formatToParts(date);
  const {weekday,hour,minute}=Object.fromEntries(parts.map(p=>[p.type,p.value]));
  const now=hour+":"+minute,i=days.indexOf(weekday);
  if(hours?.week && !during(hours.week[i],now) && !during(hours.week[(i+6)%7],now,true))return false;
  return !restaurant?.open || during(restaurant,now) || during(restaurant,now,true);
}
function orderError(theme,subtotal,dineIn,address){
  const r=theme?.business?.restaurant;
  if(!accepting(theme))return "Guest orders are paused or outside opening hours.";
  if(subtotal<r?.minimum)return "The minimum food subtotal is ₹"+r.minimum+".";
  if(!dineIn){
    if(r?.delivery===false)return "Delivery is currently unavailable.";
    if(r?.areas?.length){
      const pins=String(address||"").match(/\b[1-9]\d{5}\b/g);
      if(pins?.length!==1||!r.areas.includes(pins[0]))return "Include one supported delivery PIN code in the address.";
    }
  }
  return "";
}
async function closed(db,slug){
  const {data,error}=await db.from("hotel_profiles").select("theme").eq("hotel_slug",slug).maybeSingle();
  if(error)throw error;
  return data?.theme?.business?.hours?.closed===true;
}
module.exports={accepting,orderError,days,closed};
