"use strict";
const express = require("express");
const {rateLimit} = require("express-rate-limit");
const {createHash} = require("node:crypto");
const {z} = require("zod");
const bcrypt = require("bcryptjs");
const {matchStaffPin} = require("../utils/staff-pin-match");
const {withTenantTransaction,withAuthTransaction} = require("../utils/tenant-database");
const {requireStaffAuth} = require("../middleware/require-staff-auth");
const {getTenantRequestScope} = require("../utils/tenant-request-context");
const {clearRefreshCookie,PRINCIPAL_HOTEL_STAFF} = require("../utils/auth-session");
const {settingsRouter} = require("./owner-settings");

const strongPin = z.string().regex(/^\d{6,12}$/).refine(pin=>
  new Set(pin).size>=4 && !/^(?:\d*(\d)\1{3,}\d*|(\d{2,6})\2+)$/.test(pin) &&
  !["01234567890123456789","98765432109876543210","123123","112233","121314","123321","654321","159357","258369"].some(s=>s.includes(pin)));
const change = z.object({currentPin:z.string().regex(/^\d{4,12}$/),newPin:strongPin}).strict();
const recover = z.object({code:z.string().regex(/^[A-Za-z0-9_-]{32}$/),newPin:strongPin}).strict();
const revoke = z.union([z.object({action:z.literal("all")}).strict(),
  z.object({action:z.literal("revoke"),id:z.string().uuid()}).strict()]);
const fail=(status,message)=>{throw Object.assign(new Error(message),{ownerStatus:status});};
const invalid="Code invalid or expired. Ask the administrator for a new code.";
const retry="Choose a different PIN with 6–12 digits. Avoid common patterns and use at least four different digits.";

async function sessions(client,scope,action,target=null) {
  return (await client.query("select saas_control.owner_sessions($1,$2,$3,$4,$5) as result",
    [scope.sid,scope.version,scope.actor,action,target])).rows[0].result;
}
async function audit(client,scope,event,method) {
  await client.query("select public.task4_record_auth_security_event($1,'success','hotel_staff',$2,$3,$4,$5,null,$6::jsonb)",
    [event,scope.actor,scope.sid||null,scope.tenantId,scope.propertyId,JSON.stringify({method})]);
}
async function rotate(scope,input,digest,transaction) {
  const ids=[scope.tenantId,scope.propertyId,scope.actor];
  // Compare outside the write transaction, then require the identical digest at commit.
  const rows=await transaction(scope,async client=>(await client.query(
    "select id::text,role,pin_hash from public.hotel_staff_access where tenant_id=$1 and property_id=$2 and is_active",
    ids.slice(0,2))).rows,{readOnly:true});
  const actor=rows.find(r=>r.id===String(scope.actor)&&r.role==="owner");
  if(!actor)fail(403,digest?invalid:"Active owner required.");
  if(!digest && !await bcrypt.compare(input.currentPin,actor.pin_hash))fail(403,"Current PIN was not accepted.");
  // The property login accepts a PIN alone. A collision could authenticate a different staff member.
  if(await matchStaffPin(rows,input.newPin))fail(400,retry);
  const next=await bcrypt.hash(input.newPin,12);
  await transaction(scope,async client=>{
    if(digest){
      const consumed=await client.query("select saas_control.owner_recovery($1,true) as ok",[digest]);
      if(consumed.rows[0]?.ok!==true)fail(400,invalid);
    }else await sessions(client,scope,"pin");
    const result=await client.query("update public.hotel_staff_access set pin_hash=$4,updated_at=clock_timestamp() "+
      "where tenant_id=$1 and property_id=$2 and id=$3 and role='owner' and is_active and pin_hash=$5",
      [...ids,next,actor.pin_hash]);
    if(result.rowCount!==1)fail(409,digest?invalid:"Your credentials changed. Sign in again.");
    // task4_staff_security_change_revoke_sessions revokes the entire account atomically.
    await audit(client,scope,"credential_change",digest?"assisted":"current_pin");
  });
}
function buildOwnerRouter({auth=requireStaffAuth,transaction=withTenantTransaction,authTransaction=withAuthTransaction}={}){
  const router=express.Router();
  const limit={windowMs:15*60000,limit:6,standardHeaders:true,legacyHeaders:false,
    message:{success:false,message:"Too many attempts. Try again in 15 minutes."}};
  const run=fn=>async(req,res,next)=>{
    try{await fn(req,res,next);}catch(e){next(e);}
  };
  router.use((req,res,next)=>{res.set("Cache-Control","private, no-store");next();});
  router.post("/recover",rateLimit(limit),run(async(req,res)=>{
    const parsed=recover.safeParse(req.body);
    if(!parsed.success)fail(400,strongPin.safeParse(req.body?.newPin).success?invalid:retry);
    const digest=createHash("sha256").update(parsed.data.code).digest("hex");
    const scope=await authTransaction(async client=>(await client.query(
      "select saas_control.owner_recovery($1,false) as scope",[digest])).rows[0]?.scope,{readOnly:true});
    if(!scope?.actor)fail(400,invalid);
    await rotate(scope,parsed.data,digest,transaction);
    res.json({success:true});
  }));
  router.use(auth,run(async(req,res,next)=>{
    const p=req.authPrincipal,session=req.authSession;
    if(req.staffRole!=="owner"||p?.role!=="owner"||p.principal_type!=="hotel_staff"||
      !session?.session_id||req.staffPlan?.allowed!==true)fail(403,"An authorized owner is required.");
    const scope=getTenantRequestScope(req);
    if(p.tenant_id!==scope.tenantId||String(p.property_id)!==scope.propertyId||
      p.hotel_slug!==scope.propertySlug||req.staffHotelSlug!==p.hotel_slug)fail(403,"Property access denied.");
    // Only this pre-onboarding property has been approved for session self-service.
    // Both identifiers are from the authenticated scope, never a URL or request body.
    const legacySessionsOnly=req.staffPlan.managed===false && req.staffPlan.reason==="unmanaged" &&
      scope.propertyId==="1" && scope.propertySlug==="hotel-sai-raj";
    const websiteOnly=req.staffPlan.legacyWebsite===true && req.path==="/settings" && ["GET","PATCH"].includes(req.method);
    if(req.staffPlan.managed!==true&&!websiteOnly&&!(legacySessionsOnly&&req.path==="/sessions"))fail(403,"An authorized owner is required.");
    req.ownerScope={...scope,actor:p.principal_id,sid:session.session_id,version:session.version,legacySessionsOnly};
    next();
  }));
  require("./room-import").mount(router,transaction,run);
  router.get("/term",run(async(req,res)=>{
    const s=req.ownerScope;
    const term=await transaction(s,async c=>(await c.query(
      "select saas_control.owner_term($1,$2,$3) as term",[s.sid,s.version,s.actor])).rows[0]?.term,{readOnly:true});
    res.json({success:true,term:term||null});
  }));
  router.get("/sessions",run(async(req,res)=>{
    const scope=req.ownerScope;
    const list=await transaction(scope,c=>sessions(c,scope,"list"),{readOnly:true});
    if(scope.legacySessionsOnly){
      // Expose only ongoing sign-ins. The current session uses the normal logout endpoint.
      const active=list.filter(row=>row.active===true).map(({current,id,started,lastSeen})=>
        ({current,started,lastSeen,active:true,...(current?{}:{id})}));
      return res.json({success:true,sessions:active,sessionsOnly:true});
    }
    res.json({success:true,sessions:list});
  }));
  router.post("/sessions",run(async(req,res)=>{
    const input=revoke.safeParse(req.body);
    if(!input.success)fail(400,"Select an active device.");
    const {action,id}=input.data,scope=req.ownerScope;
    if(scope.legacySessionsOnly&&action!=="revoke")fail(403,"Select one other session.");
    await transaction(scope,async c=>{
      if(scope.legacySessionsOnly){
        // Reject stale, current and foreign targets uniformly. The update RPC
        // independently enforces actor, property and target on the write.
        const active=await sessions(c,scope,"list");
        if(!active.some(row=>row.active===true&&row.current===false&&row.id===id))
          fail(404,"Session unavailable.");
      }
      if(await sessions(c,scope,action,id)!==true)fail(404,"Session unavailable.");
      await audit(c,scope.legacySessionsOnly?{...scope,sid:id}:scope,"session_revoke",action);
    });
    if(action==="all")clearRefreshCookie(res,PRINCIPAL_HOTEL_STAFF);
    res.json({success:true});
  }));
  // The settings RPC rechecks the enrolled owner, section grant and property inside the transaction.
  router.use("/settings",settingsRouter({transaction,fail,run}));
  // Keep every other owner route, including future ones, managed-only.
  router.use((req,res,next)=>{
    if(req.staffPlan.managed!==true)fail(403,"An authorized owner is required.");
    next();
  });
  router.post("/pin",rateLimit({...limit,keyGenerator:req=>"owner:"+req.ownerScope.actor}),run(async(req,res)=>{
    const input=change.safeParse(req.body);
    if(!input.success)fail(400,retry);
    await rotate(req.ownerScope,input.data,null,transaction);
    clearRefreshCookie(res,PRINCIPAL_HOTEL_STAFF);
    res.json({success:true});
  }));
  router.use((error,req,res,next)=>{
    if(res.headersSent)return next(error);
    if(error.ownerStatus||error.catalogueStatus)return res.status(error.ownerStatus||error.catalogueStatus).json({success:false,message:error.message});
    if(error.code==="P0001")return res.status(403).json({success:false,message:"Access changed. Sign in again."});
    console.error("Owner request failed",error.code||"unknown");
    return res.status(503).json({success:false,message:"Owner service unavailable. Refresh before retrying."});
  });
  return router;
}
module.exports={buildOwnerRouter,strongPin,rotate};
