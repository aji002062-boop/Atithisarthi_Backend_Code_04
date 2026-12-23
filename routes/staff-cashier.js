"use strict";

const express=require("express");
const {requireStaffAuth}=require("../middleware/require-staff-auth");
const {withTenantTransaction}=require("../utils/tenant-database");
const {getTenantRequestScope}=require("../utils/tenant-request-context");
const {fetchHotelFeatureConfig}=require("../utils/hotel-feature-settings");
const {projectFeatures}=require("../saas/entitlements");
const {supabase}=require("../utils/supabase");
const {check,quote,collect,shifts,shiftAction,zone}=require("../utils/pos-cashier");
const {adjust,receipt}=require("../utils/pos-adjustments");
const legacy=require("../utils/pos-legacy");
const {rateLimit}=require("express-rate-limit");
const {day}=require("../utils/property-day-close");

function context(req) {
  const scope=getTenantRequestScope(req);
  const p=req.authPrincipal;
  check(p?.principal_type==="hotel_staff" && req.authSession?.session_id && p.role===req.staffRole &&
    p.hotel_slug===scope.propertySlug && req.staffHotelSlug===p.hotel_slug && String(p.tenant_id)===scope.tenantId &&
    String(p.property_id)===String(scope.propertyId) && /^\d+$/.test(String(p.principal_id)) &&
    req.staffPlan?.allowed,"Sign in again to verify hotel access.",403);
  return {scope,keys:[scope.tenantId,scope.propertyId,scope.propertySlug],actor:String(p.principal_id),
    name:req.staffUser.displayName,owner:p.role==="owner",rights:req.staffUser.access?.rights||[]};
}
function failure(res,error) {
  if (!error.cashierStatus) console.error("Cashier request failed",error.code||error.name);
  return res.status(error.cashierStatus||503).json({success:false,message:error.cashierStatus?error.message:
    "Could not verify the records. Refresh and check the latest status before retrying."});
}

// Called only after the ordinary order authorization, module and charge guards.
async function saveCollection(req,res,family,render) {
  try {
    const ctx=context(req);
    check(ctx.owner || ctx.rights.includes("collect"),"Collection access required.",403);
    const result=await withTenantTransaction(ctx.scope,db=>collect(db,ctx,req.params.id,family,req.body));
    const orders=await render(result.rows);
    return res.json({success:true,idempotentReplay:result.replay,...(family?{orders}:{order:orders[0]})});
  } catch (error) { return failure(res,error); }
}

function buildCashierRouter({auth=requireStaffAuth,transaction=withTenantTransaction,
  features=slug=>fetchHotelFeatureConfig(supabase,slug)}={}) {
  const router=express.Router();
  function handle(task,fn) {
    return async (req,res)=>{
      res.set("Cache-Control","private, no-store");
      try {
        const ctx=context(req);
        check(ctx.owner || ctx.rights.includes(task),"Access denied.",403);
        const f=projectFeatures(await features(req.staffHotelSlug),req.staffPlan);
        ctx.types=["food","rooms","combined"].filter((_,i)=>[f.canUseFoodReports,f.canUseRoomReports,f.canUseCombinedReports][i]);
        if (task==="collect" || task==="adjust") check(f.canUseFood,"Restaurant access required.",403);
        const data=await transaction(ctx.scope,db=>fn(db,ctx,req),{readOnly:req.method==="GET"});
        res.json({success:true,...data});
      } catch (error) { return failure(res,error); }
      finally { if (task==="adjust" && req.body?.currentPin) req.body.currentPin=""; }
    };
  }
  router.get("/quote/:id",auth,handle("collect",(db,c,r)=>quote(db,c,r.params.id,r.query.family==="1")));
  router.get("/receipt/:id",auth,handle("collect",async(db,c,r)=>({
    receipt:await receipt(db,c,r.params.id),timezone:zone()
  })));
  const attempts=rateLimit({windowMs:15*60000,limit:5,skipSuccessfulRequests:true,
    standardHeaders:true,legacyHeaders:false,keyGenerator:req=>"pos:"+req.authPrincipal?.principal_id,
    message:{success:false,message:"Too many failed approvals. Try again in 15 minutes."}});
  router.get("/legacy-tables",auth,handle("adjust",async(db,c)=>({orders:await legacy.list(db,c)})));
  router.post("/legacy-tables",auth,attempts,handle("adjust",(db,c,r)=>legacy.close(db,c,r.body)));
  router.post("/receipt/:id/correct",auth,attempts,handle("adjust",async(db,c,r)=>({
    receipt:await adjust(db,c,r.params.id,r.body),timezone:zone()
  })));
  router.get("/shifts",auth,handle("collect",async(db,c)=>({shifts:await shifts(db,c),timezone:zone()})));
  router.post("/shifts",auth,handle("collect",async(db,c,r)=>({shift:await shiftAction(db,c,r.body)})));
  router.get("/day",auth,handle("reports",(db,c,r)=>day(db,c,r.query)));
  router.post("/day",auth,handle("reports",(db,c,r)=>day(db,c,r.body,true)));
  return router;
}
module.exports={buildCashierRouter,saveCollection,context,failure};
