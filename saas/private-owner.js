"use strict";

// A single, admin-supervised exercise in the loopback process. No database grants,
// hotel activation, service credentials or admin tokens are issued to the owner.
const crypto = require("node:crypto");
const { AsyncLocalStorage } = require("node:async_hooks");
const scope = Object.freeze({tenantId:"6a418cb1-00a5-4129-94c5-c7b6229e80f1", propertyId:"12", propertySlug:"royal-test-01"});
const ownerId = "15";
const context = new AsyncLocalStorage();
let enabled = false, grant = null, session = null;

function install() {
  const e = process.env;
  if (e.SERVEHOTELS_CONNECTED_LOCAL !== "true" || e.NODE_ENV !== "development" || e.PORT !== "5001" ||
      e.FRONTEND_URL !== "http://localhost:5501" || e.SUPABASE_URL?.replace(/\/$/, "") !== "https://bshkrtyrykaxaypzntzv.supabase.co" ||
      !["AUTH_RBAC_ENFORCEMENT_ENABLED","AUTH_SESSION_ISSUANCE_ENABLED","TENANT_RUNTIME_WRITES_ENABLED",
        "TASK8_CONTROL_PLANE_ENABLED","TASK8_ENTITLEMENT_ENFORCEMENT_ENABLED"].every(key=>e[key]==="true")) {
    throw Error("Unexpected private testing configuration");
  }
  enabled = true;
}
function forSlug(slug) { return enabled && String(slug).trim().toLowerCase() === scope.propertySlug; }
function localRequest(req) {
  return enabled && req.socket?.remoteAddress === "127.0.0.1" && req.headers.host === "localhost:5001" &&
    req.headers.origin === "http://localhost:5501" && !req.headers.forwarded && !req.headers["x-forwarded-for"];
}
function denied() {
  throw Object.assign(Error("Private owner test is unavailable"), {status:403,code:"TASK8_PRIVATE_OWNER_UNAVAILABLE"});
}
function stop() { grant = null; session = null; }
function approved(detail) {
  const t=detail?.tenant, ready=detail?.readiness, sub=detail?.subscription;
  return t?.tenantId===scope.tenantId && String(t.propertyId)===scope.propertyId && t.propertySlug===scope.propertySlug &&
    t.managed===true && t.state==="approved_for_test" && t.isPubliclyActive===false &&
    ready?.ownerAssigned===true && (ready.configurationReady===true || (ready.subscriptionEligible===false && ready.draftConfigurationReady===true)) && ready.publicGoLiveEnabled===false &&
    sub?.tenantId===scope.tenantId && sub.productionBillingEnabled===false && sub.providerMode==="mock_test";
}
function allowed(sub, capability, operation, now=Date.now()) {
  if (!sub || !["pms","pos","continuity","reporting","website","qr_ordering"].includes(capability)) return false;
  // Match the existing commercial window and continuity rules for already-open work.
  if (["complete","refund","reconcile","export","security"].includes(operation)) return true;
  if (operation==="read") return capability==="continuity" || sub.contract?.capabilities?.[capability]===true;
  if (!["create","configure"].includes(operation)) return false;
  const active = ["trialing","test_active","complimentary","paid_active"].includes(sub.recordedStatus)
    ? now < Date.parse(sub.graceEndsAt)
    : sub.recordedStatus==="cancelled" && now < Date.parse(sub.periodEndsAt);
  return active && (capability==="continuity" || sub.contract?.capabilities?.[capability]===true);
}

// Use only the admin-authorized tenants.get projection. No owner-supplied SQL,
// identity, commercial flags or scope. PIN material is fetched only at sign-in.
async function snapshot(g, login=false, explain=false) {
  if (!enabled || !g || g.expires<=Date.now()) denied();
  const { withTenantTransaction } = require("../utils/tenant-database");
  const { supabase } = require("../utils/supabase");
  const [data, tenant] = await Promise.all([
    withTenantTransaction(scope, async client=>{
      const res=await client.query(
        (explain ? "explain " : "") + "select a.id,a.role,a.display_name,a.kds_role,a.hotel_slug,a.tenant_id,a.property_id,"+
        (login ? "a.pin_hash," : "")+
        "saas_control.execute($1::uuid,$2::bigint,'tenants.get',jsonb_build_object('tenantId',$3::uuid::text),null,null) as detail "+
        "from public.hotel_staff_access a join public.hotels h on h.tenant_id=a.tenant_id and h.id=a.property_id and h.slug=a.hotel_slug "+
        "where h.tenant_id=$3::uuid and h.id=$4 and h.slug=$5 and h.is_active=false and a.id=$6 and a.role='owner' and a.is_active=true",
        [g.sid,g.version,scope.tenantId,scope.propertyId,scope.propertySlug,ownerId]);
      return res.rows[0];
    }),
    supabase.from("tenants").select("status").eq("id",scope.tenantId).maybeSingle()
  ]);
  if (tenant.error || tenant.data?.status!=="active" || g.expires<=Date.now()) denied();
  if (explain) return !!data?.["QUERY PLAN"];
  if (!approved(data?.detail)) denied();
  return data;
}
async function preflight() {
  // Validate the prepared query and grants without executing a session or retrieving credentials.
  if (!await snapshot({sid:crypto.randomUUID(),version:"1",expires:Date.now()+30000},true,true)) denied();
}
async function activate(req, expires) {
  if (!localRequest(req) || req.authPrincipal?.principal_type!=="platform_admin" || !Number.isFinite(expires)) denied();
  const g=Object.freeze({sid:req.authSession.session_id,version:req.authSession.version,
    expires:Math.min(Date.now()+900000,expires)});
  const {detail}=await snapshot(g);
  if (!allowed(detail.subscription,'continuity','create')) denied();
  grant=g; session=null;
  return {expires:new Date(g.expires).toISOString(),status:detail.subscription.status};
}
function grantOpen() { return enabled && !!grant && grant.expires>Date.now(); }
function isSession(sid) { return enabled && !!session && session.sid===sid; }
function logout(sid) { if (isSession(sid)) session=null; }
function current(slug) { return forSlug(slug) && context.getStore()?.privateOwner===true; }
function scoped(sub,work,sid) { return context.run({privateOwner:true,sub,sid},work); }
function checkoutEnabled() {
  const sid=context.getStore()?.sid;
  return current(scope.propertySlug) && grantOpen() && isSession(sid) && session.g===grant;
}
function features(row,slug) {
  if (!current(slug) || row?.enable_room_module!==true || row?.enable_food_module!==true) return row;
  const caps=context.getStore().sub.contract?.capabilities || {};
  return {...row,enable_room_booking:true,enable_food_ordering:true,enable_room_service:true,
    enable_room_reports:caps.reporting===true,enable_food_reports:caps.reporting===true,
    enable_combined_reports:caps.reporting===true,enable_combined_billing:true};
}
function ordering(settings) {
  return current(settings?.hotelSlug) && settings.exists && settings.schemaReady
    ? {...settings,staffOrderingEnabled:true} : settings;
}
async function login(req,res,respond) {
  const g=grant;
  if (!localRequest(req) || !forSlug(req.validatedBody?.hotelSlug) || !grantOpen()) denied();
  const row=await snapshot(g,true);
  const {pin_hash,detail,...staff}=row;
  const auth=require("../utils/auth-session");
  if (!pin_hash || !await require("bcryptjs").compare(req.validatedBody.pin,pin_hash)) {
    await auth.recordSecurityEvent({eventType:"login_failure",outcome:"failure",requestId:req.requestId || null,
      safeContext:{principal_kind:"hotel_staff"}}).catch(()=>{});
    return res.status(401).json({success:false,message:"Invalid hotel slug or PIN"});
  }
  const sid=crypto.randomUUID();
  const principal={...staff,principal_type:"hotel_staff",principal_id:ownerId,session_id:sid,version:1};
  const token=auth.signAccessToken(principal,sid);
  const payload=await scoped(detail.subscription,()=>respond(staff));
  payload.features=require("./entitlements").projectFeatures(payload.features,plan(detail.subscription));
  if (g!==grant || !grantOpen()) denied();
  session=Object.freeze({sid,g});
  res.set("Cache-Control","no-store");
  return res.json({success:true,token,staffUser:{...payload,privateCheckout:true},accessExpiresAt:new Date(g.expires).toISOString()});
}
async function validate(req,decoded) {
  const s=session;
  if (!localRequest(req) || !isSession(decoded.sid) || !grantOpen() || s.g!==grant ||
      decoded.principal_type!=="hotel_staff" || String(decoded.sub)!==ownerId ||
      decoded.tenant_id!==scope.tenantId || String(decoded.property_id)!==scope.propertyId) denied();
  const {detail,...staff}=await snapshot(s.g).catch(error=>{
    if (session===s && ["TASK8_PRIVATE_OWNER_UNAVAILABLE","P0001"].includes(error.code)) stop();
    throw error;
  });
  if (s!==session || s.g!==grant) denied();
  return {principal:{...staff,principal_type:"hotel_staff",principal_id:ownerId,session_id:s.sid,version:1},
    sub:detail.subscription};
}
// Only these manager routes belong to PMS tax setup. Payment methods, table
// policy, gateway and QR administration stay outside private owner access.
const roomTaxRoutes = [
  /^GET \/api\/staff\/room-management\/configuration\/?$/,
  /^PUT \/api\/staff\/room-management\/tax\/settings\/?$/,
  /^POST \/api\/staff\/room-management\/tax\/(?:preview|rules|rules\/[1-9][0-9]*\/(?:activate|retire))\/?$/,
  /^PATCH \/api\/staff\/room-management\/tax\/rules\/[1-9][0-9]*\/?$/
];
function plan(sub) {
  return {managed:true, capabilities:sub?.contract?.capabilities,
    commercialActive:allowed(sub,"continuity","create")};
}
function decision(permission,capability,operation,req) {
  const sub=context.getStore()?.sub;
  if (permission==="settings.manage") {
    const route = String(req?.method || "") + " " + String(req?.originalUrl || "").split("?")[0];
    const eligible = current(req?.staffHotelSlug) && req?.staffRole==="owner" &&
      roomTaxRoutes.some(pattern=>pattern.test(route));
    return {...plan(sub),allowed:eligible && allowed(sub,"pms","configure")};
  }
  if (/^(gateway|qr)\./.test(permission)) return {allowed:false};
  return {...plan(sub),allowed:allowed(sub,capability,operation)};
}
module.exports={install,preflight,forSlug,localRequest,scope,activate,stop,login,validate,grantOpen,isSession,logout,scoped,
  current,checkoutEnabled,features,ordering,decision,approved,allowed};
