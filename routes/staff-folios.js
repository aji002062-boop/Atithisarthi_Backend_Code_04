"use strict";
const express=require("express");
const {requireStaffAuth}=require("../middleware/require-staff-auth");
const {context,failure}=require("./staff-cashier");
const {withTenantTransaction}=require("../utils/tenant-database");
const {fetchHotelFeatureConfig}=require("../utils/hotel-feature-settings");
const {projectFeatures}=require("../saas/entitlements");
const {supabase}=require("../utils/supabase");
const {check}=require("../utils/pos-cashier");
const {read,write,preview,attention}=require("../utils/stay-folios");
function buildFolioRouter({auth=requireStaffAuth,transaction=withTenantTransaction,checkoutEnabled,
  features=slug=>fetchHotelFeatureConfig(supabase,slug)}={}) {
  const router=express.Router();
  const handle=action=>async(req,res)=>{
    res.set("Cache-Control","private, no-store");
    try {
      const c=context(req);
      check(c.owner||(action===attention?c.rights.includes("roomCheckout"):
        ["rooms","stays","roomPay"].every(k=>c.rights.includes(k))),"Folio access required.",403);
      const raw=await features(c.keys[2]);
      const projected=projectFeatures(raw,req.staffPlan);
      check(projected.canUseRooms,"Hotel module required.",403);
      c.food=projected.canUseRoomService&&c.owner;
      if(c.owner){
        const {env}=require("../config/env");
        const {roomOnlyEligible}=require("../saas/room-only-checkout");
        c.canCheckout=checkoutEnabled?checkoutEnabled():!!(env.task6RoomCheckoutFinalizerEnabled&&env.tenantRuntimeWritesEnabled&&
          env.roomCombinedCheckoutEnabled&&raw.enableRoomBooking&&
          (roomOnlyEligible(raw,req.staffPlan)||c.food&&raw.enableCombinedBilling));
      }
      c.canBook=raw.enableRoomBooking===true&&(c.owner||c.rights.includes("book"));
      const result=await transaction(c.scope,db=>action(db,c,action===read?req.query:action===attention?req.params:req.body),{readOnly:action!==write});
      res.json({success:true,...result});
    }catch(e){
      if(e.cashierStatus)return failure(res,e);
      const error=String(e.code||"")+" "+String(e.message||"");
      const reason=/ROOM_ADVANCE_REQUIRED/.test(error)?"Booking advances required. Book each stay through New booking and link the reservations here.":
        /ROOM_ADVANCE|ROOM_PAYMENT|ROOM_MULTIPLE/.test(error)?"Check the room payment policy, booking balance and receipt reference.":
        /23P01|TASK6_BOOKING|40001|40P01/.test(error)?"A room is no longer available or the stay changed. Refresh and try again.":
        /23505/.test(error)?"Duplicate reference. Review the existing entry.":
        /ROOM_TAX|GST configuration/.test(error)?"Check the hotel GST configuration for these dates.":"";
      if(reason)return res.status(409).json({success:false,message:reason});
      return failure(res,e);
    }
  };
  router.get("/",auth,handle(read));
  router.get("/attention/:id",auth,handle(attention));
  router.post("/quote",auth,handle(preview));
  router.post("/",auth,handle(write));
  return router;
}
module.exports={buildFolioRouter};
