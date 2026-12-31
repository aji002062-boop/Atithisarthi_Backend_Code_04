"use strict";

const express = require("express");
const { rateLimit } = require("express-rate-limit");
const { randomInt } = require("node:crypto");
const bcrypt = require("bcryptjs");
const { z } = require("zod");
const { requireStaffAuth, requireStaffManagerAccess } = require("../middleware/require-staff-auth");
const { withTenantTransaction } = require("../utils/tenant-database");
const { getTenantRequestScope } = require("../utils/tenant-request-context");

const jobs = require("../utils/staff-jobs");
const access = z.object({
  job:z.enum(Object.keys(jobs.presets)),
  rights:z.array(z.enum(Object.keys(jobs.tasks))).min(1).max(Object.keys(jobs.tasks).length)
}).strict().refine(value=>jobs.valid(value.job,value.rights));
const fields = {
  displayName: z.string().trim().min(2).max(80).regex(/^[^\u0000-\u001f\u007f<>]+$/),
  department: z.enum(["general","front_desk","restaurant","kitchen","housekeeping"]),
  access
};
const proof = z.string().regex(/^[0-9]{4,80}$/);
const create = z.object({...fields, ownerPin:proof}).strict();
const update = z.discriminatedUnion("action", [
  z.object({action:z.literal("edit"), ...fields}).strict(),
  z.object({action:z.literal("reset"), ownerPin:proof}).strict(),
  z.object({action:z.literal("deactivate")}).strict(),
  // Reactivation also rotates the PIN. Never reinstate a departed employee's credential.
  z.object({action:z.literal("activate"), ownerPin:proof}).strict()
]);
const columns = `access_profile,id::text, display_name as "displayName", role, kds_role as "kitchenRole",
  coalesce(department,'general') as department, is_active as active, last_login_at as "lastLogin"`;
const scope = "tenant_id=$1 and property_id=$2 and hotel_slug=$3";
const deny = (status,message) => ({status,body:{success:false,message}});
const ok = (data,status=200) => ({status,body:{success:true,...data}});

function present(row) {
  const {access_profile,...member}=row;
  return {...member,access:jobs.profile(row)};
}
async function manage(client, identity, input, id) {
  const keys=[identity.tenantId,identity.propertyId,identity.slug];
  if (!input) {
    const {rows}=await client.query(`select ${columns} from public.hotel_staff_access where ${scope}
      order by role='owner' desc,is_active desc,display_name,id`, keys);
    const {rows:[context]}=await client.query("select saas_control.team_rule_context() as rules from public.hotel_staff_access where "+scope+" and role='owner' and is_active limit 1",keys);
    return ok({members:rows.map(present),limit:identity.limit,presets:jobs.presets,tasks:jobs.tasks,policy:context?.rules||{}});
  }

  // Serialize team changes for this owner and recheck the manager in the scoped transaction.
  const {rows:[actor]}=await client.query(`select pin_hash from public.hotel_staff_access where ${scope}
    and id=$4 and role='owner' and is_active for update`,[...keys,identity.actor]);
  if (!actor) return deny(403,"An active property owner is required.");
  if (input.ownerPin && !await bcrypt.compare(input.ownerPin,actor.pin_hash)) {
    return deny(403,"Owner PIN confirmation failed.");
  }
  let member;
  if (id) {
    const {rows}=await client.query(`select id,is_active from public.hotel_staff_access where ${scope}
      and id=$4 and role='staff' for update`,[...keys,id]);
    member=rows[0];
    if (!member) return deny(404,"Staff member not found.");
    if ((input.action==="activate" && member.is_active) ||
        (["reset","deactivate"].includes(input.action) && !member.is_active)) {
      return deny(409,"Account status changed. Reopen Staff management.");
    }
  }
  const issue = !id || ["reset","activate"].includes(input.action);
  const pin = issue ? String(randomInt(100000000000,1000000000000)) : null;
  const digest = pin ? await bcrypt.hash(pin,12) : null;
  const assignment=input.access && [input.displayName,input.department,jobs.legacyRole(input.access.rights),JSON.stringify(input.access)];
  let result;
  if (!id) {
    result=await client.query(`insert into public.hotel_staff_access
      (tenant_id,property_id,hotel_slug,role,display_name,department,kds_role,access_profile,pin_hash,is_active)
      values ($1,$2,$3,'staff',$4,$5,$6,$7::jsonb,$8,true) returning ${columns}`,
      [...keys,...assignment,digest]);
  } else {
    const statement = input.action==="edit" ? "display_name=$5,department=$6,kds_role=$7,access_profile=$8::jsonb"
      : input.action==="deactivate" ? "is_active=false"
      : input.action==="activate" ? "pin_hash=$5,is_active=true" : "pin_hash=$5";
    const args = input.action==="edit" ? assignment
      : input.action==="deactivate" ? [] : [digest];
    result=await client.query(`update public.hotel_staff_access set ${statement},updated_at=clock_timestamp()
      where ${scope} and id=$4 and role='staff' returning ${columns}`,[...keys,id,...args]);
  }
  if (result.rowCount!==1) throw new Error("Account write was not confirmed");
  return ok({member:present(result.rows[0]),...(pin?{issuedPin:pin}:{})},id?200:201);
}

function buildTeamRouter({auth=requireStaffAuth,transaction=withTenantTransaction}={}) {
  const router=express.Router();
  router.use((req,res,next)=>{res.set("Cache-Control","private, no-store");next();});
  router.use(auth,requireStaffManagerAccess);
  router.use((req,res,next)=>{
    const p=req.authPrincipal;
    if (req.staffRole!=="owner" || p?.role!=="owner" || p.principal_type!=="hotel_staff" ||
        !req.authSession?.session_id || !req.staffPlan?.allowed ||
        (req.staffPlan.managed && !req.staffPlan.commercialActive && req.method!=="GET")) {
      return res.status(403).json(deny(403,"An authorized owner session is required.").body);
    }
    return next();
  });
  const confirmations=rateLimit({windowMs:15*60000,limit:8,standardHeaders:true,legacyHeaders:false,
    keyGenerator:req=>"owner:"+req.authPrincipal.principal_id,
    skipSuccessfulRequests:true,skip:req=>!["reset","activate"].includes(req.body?.action)&&req.method!=="POST",
    message:{success:false,message:"Too many failed confirmations. Try again later."}});
  async function handle(req,res) {
    const id=req.params.id;
    if (id && (!/^[1-9][0-9]{0,18}$/.test(id)||BigInt(id)>9223372036854775807n)) return res.sendStatus(404);
    const parsed=req.method==="GET" ? null : (id?update:create).safeParse(req.body);
    if (parsed && !parsed.success) return res.status(400).json(deny(400,"Check the name, department, permissions and PIN. Refresh this page if you still see Kitchen role.").body);
    try {
      const context=getTenantRequestScope(req);
      const p=req.authPrincipal;
      if (String(p.tenant_id)!==context.tenantId || String(p.property_id)!==String(context.propertyId) ||
          !p.hotel_slug || p.hotel_slug!==req.staffHotelSlug) return res.sendStatus(403);
      const identity={...context,actor:p.principal_id,slug:p.hotel_slug,limit:req.staffPlan.limits?.staff??null};
      const result=await transaction(context,client=>manage(client,identity,parsed?.data,id),{readOnly:!parsed});
      return res.status(result.status).json(result.body);
    } catch(error) {
      if (error?.message==="TASK8_OWNER_RESOURCE_DISABLED") {
        return res.status(403).json(deny(403,"Adding or reactivating staff is disabled by the platform administrator.").body);
      }
      if (error?.message==="TASK8_RESOURCE_LIMIT_REACHED") {
        return res.status(409).json(deny(409,"Staff limit reached. Deactivate a staff member or review the plan.").body);
      }
      return res.status(503).json(deny(503,"Staff management is unavailable. Refresh the list before retrying.").body);
    }
  }
  router.get("/",handle);
  router.post("/",confirmations,handle);
  router.patch("/:id",confirmations,handle);
  return router;
}
module.exports={buildTeamRouter,manage};
