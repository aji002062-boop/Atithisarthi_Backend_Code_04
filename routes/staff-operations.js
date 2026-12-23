"use strict";
const express=require("express");
const {requireStaffAuth}=require("../middleware/require-staff-auth");
const {context,failure}=require("./staff-cashier");
const {withTenantTransaction}=require("../utils/tenant-database");
const {fetchHotelFeatureConfig}=require("../utils/hotel-feature-settings");
const {projectFeatures}=require("../saas/entitlements");
const {supabase}=require("../utils/supabase");
const {scope,check}=require("../utils/pos-cashier");
const {readInput,post}=require("../utils/property-journal");
const {books}=require("../utils/operations-books");
const {floor,move}=require("../utils/pos-table-move");
const {checkQuote,split}=require("../utils/pos-guest-checks");

function buildOperationsRouter({auth=requireStaffAuth,transaction=withTenantTransaction,
  features=slug=>fetchHotelFeatureConfig(supabase,slug)}={}) {
  const router=express.Router();
  function route(page,task,action) {
    return async(req,res)=>{
      res.set("Cache-Control","private, no-store");
      try {
        const c=context(req);
        check(c.owner||(task&&c.rights.includes(task)),"Access denied.",403);
        const f=projectFeatures(await features(c.keys[2]),req.staffPlan);
        c.food=f.canUseFood&&(page!=="books"||f.canUseFoodReports);
        c.rooms=f.canUseRooms&&f.canUseRoomReports;
        check(c.food||(page==="books"&&c.rooms),"This module is unavailable.",403);
        const data=await transaction(c.scope,db=>action(db,c,req),{readOnly:req.method==="GET"});
        res.json({success:true,...data});
      } catch(e){failure(res,e);}
    };
  }
  router.get("/books",auth,route("books",null,async(db,c,r)=>{
    const {view}=await books(db,c,r.query);
    return {...view,food:c.food,rooms:c.rooms};
  }));
  router.post("/books",auth,route("books",null,async(db,c,r)=>{
    const input=readInput(r.body);
    check(!["move","split"].includes(input.kind),"Choose the appropriate POS action.",400);
    check(c.food||!["stock","recipe","purchase","return","count","waste","supplier","supplierPayment"].includes(input.kind),
      "Restaurant access required.",403);
    return post(db,c,input,async d=>(await books(db,c,r.query)).prepare(input.kind,d));
  }));
  router.get("/floor",auth,route("floor","take",async(db,c)=>({
    tables:await floor(db,c),
    history:(await db.query(`select recorded_at,actor_name,details from public.property_operations
      where ${scope} and kind='move' order by seq desc limit 20`,c.keys)).rows
  })));
  router.post("/floor",auth,route("floor","take",(db,c,r)=>{
    const input=readInput(r.body);
    check(input.kind==="move","Invalid table request.",400);
    return post(db,c,input,d=>move(db,c,d));
  }));
  router.get("/checks",auth,route("checks","collect",async(db,c,r)=>{
    const {order,family}=r.query;
    if(order) return checkQuote(db,c,order,family==="1");
    const {rows}=await db.query(`select id::text,table_number from public.orders where ${scope}
      and status in ('new','confirmed','preparing','completed') and payment_status='unpaid'
      and payment_gateway is null and gateway_order_id is null and room_service_charge_to_room is not true
      order by created_at desc limit 100`,c.keys);
    const history=(await db.query(`select recorded_at,details from public.property_operations where ${scope}
      and kind='split' order by seq desc limit 30`,c.keys)).rows;
    return {orders:rows,history};
  }));
  router.post("/checks",auth,route("checks","collect",(db,c,r)=>{
    const input=readInput(r.body);
    check(input.kind==="split","Invalid guest check.",400);
    return post(db,c,input,d=>split(db,c,d));
  }));
  return router;
}
module.exports={buildOperationsRouter};
