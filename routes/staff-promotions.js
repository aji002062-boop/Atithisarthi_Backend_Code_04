"use strict";
const express = require("express");
const {z} = require("zod");
const {requireStaffAuth} = require("../middleware/require-staff-auth");
const {withTenantTransaction} = require("../utils/tenant-database");
const {getTenantRequestScope} = require("../utils/tenant-request-context");
const {invalidateCachedPublicRoutePrefix} = require("../utils/public-route-cache");

const copy = n => z.string().trim().max(n).regex(/^[^<>\x00-\x08\x0b\x0c\x0e-\x1f]*$/);
function secureAddress(s) {
  if (!s) return true;
  try {
    const url = new URL(s);
    return /^https:\/\//i.test(s) && url.protocol==="https:" && !url.username && !url.password && !/[\\\s]/.test(s);
  } catch { return false; }
}
const fields = {
  title:copy(160).min(2), description:copy(4000), imageUrl:copy(2000).refine(secureAddress),
  ctaText:copy(120), ctaLink:copy(2000).refine(v=>secureAddress(v)||/^\/(?![\/\\])[^\s\\]*$/.test(v)),
  displayMode:z.enum(["once_per_session","once_per_day","every_visit"]),
  startAt:z.string().datetime().nullable(), endAt:z.string().datetime().nullable(),
  priority:z.number().int().min(0).max(100000), active:z.boolean()
};
const stamp = z.string().min(1).max(64);
const valid = x => (!x.startAt || !x.endAt || Date.parse(x.startAt)<Date.parse(x.endAt))
  && Boolean(x.ctaLink)===Boolean(x.ctaText);
const schemas = {
  POST:z.object(fields).strict().refine(valid),
  PATCH:z.object({...fields,stamp}).strict().refine(valid),
  DELETE:z.object({stamp}).strict()
};
const scope = "tenant_id=$1 and property_id=$2 and hotel_slug=$3";
const columns = `id::text,title,description,image_url as "imageUrl",cta_text as "ctaText",
  cta_link as "ctaLink",is_active as active,display_mode as "displayMode",
  start_at as "startAt", end_at as "endAt",priority,updated_at::text as stamp`;
const decline = (status,message)=>({status,body:{success:false,message}});
const forbidden = ()=>decline(403,"An active owner account, website plan and founder permission are required.");
async function promotions(client, keys, method, id, value) {
  if ((await client.query("select saas_control.promotion_access() as allowed")).rows[0]?.allowed!==true)
    return decline(403,"Ask your SaaS administrator to enable website promotions for this business.");
  if (method==="GET") {
    const {rows}=await client.query(`select ${columns} from public.hotel_popup_notifications
      where ${scope} order by updated_at desc,id desc`, keys);
    return {status:200,body:{success:true,items:rows}};
  }
  const table="public.hotel_popup_notifications";
  const conflict=()=>decline(409,"This offer changed or is active. Reload the list and pause it before deleting.");
  if (method==="DELETE") {
    const result=await client.query(`delete from ${table} where ${scope} and id=$4 and updated_at::text=$5 and is_active is false`,
      [...keys,id,value.stamp]);
    return result.rowCount===1 ? {status:200,body:{success:true}} : conflict();
  }
  const args=[...keys,value.title,value.description,value.imageUrl,value.ctaText,value.ctaLink,
    value.active,value.displayMode,value.startAt,value.endAt,value.priority];
  const {rows}=method==="POST"
    ? await client.query(`insert into ${table}
      (tenant_id,property_id,hotel_slug,title,description,image_url,cta_text,cta_link,is_active,
       display_mode,start_at,end_at,priority,updated_at)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,clock_timestamp()) returning ${columns}`,args)
    : await client.query(`update ${table} set title=$4,description=$5,image_url=$6,
       storage_path=case when image_url=$6 then storage_path else null end,cta_text=$7,cta_link=$8,
       is_active=$9,display_mode=$10,start_at=$11,end_at=$12,priority=$13,updated_at=clock_timestamp()
       where ${scope} and id=$14 and updated_at::text=$15 returning ${columns}`,[...args,id,value.stamp]);
  return rows.length===1 ? {status:method==="POST"?201:200,body:{success:true,item:rows[0]}} : conflict();
}

function buildPromotionRouter({auth=requireStaffAuth,transaction=withTenantTransaction}={}) {
  const router=express.Router();
  router.use(auth);
  async function handle(req,res) {
    res.set("Cache-Control","private, no-store");
    const p=req.authPrincipal, plan=req.staffPlan;
    if (req.staffRole!=="owner" || p?.role!=="owner" || p.principal_type!=="hotel_staff" ||
        !req.authSession?.session_id || !plan?.allowed ||
        (plan.legacyWebsite!==true && (!plan.managed || !plan.commercialActive || !plan.capabilities?.website)) ||
        !p.hotel_slug || p.hotel_slug!==req.staffHotelSlug) {
      return res.status(403).json(forbidden().body);
    }
    const id=req.params.id;
    if (id && (!/^[1-9][0-9]{0,18}$/.test(id)||BigInt(id)>9223372036854775807n)) return res.sendStatus(404);
    const input=schemas[req.method]?.safeParse(req.body);
    if (req.method!=="GET" && !input?.success) return res.status(400).json(decline(400,
      "Check the title, date range, HTTPS image and button link. Use both a button label and link, or leave both empty.").body);
    try {
      const ctx=getTenantRequestScope(req);
      if (String(p.tenant_id)!==ctx.tenantId || String(p.property_id)!==String(ctx.propertyId)) return res.sendStatus(403);
      const result=await transaction(ctx,client=>promotions(client,[ctx.tenantId,ctx.propertyId,p.hotel_slug],
        req.method,id,input?.data),{readOnly:req.method==="GET"});
      if (input && result.body.success) invalidateCachedPublicRoutePrefix("popup-notification:"+p.hotel_slug+":");
      return res.status(result.status).json(result.body);
    } catch {
      return res.status(503).json(decline(503,"Website offers are unavailable. Reload the list before retrying.").body);
    }
  }
  router.get("/",handle);
  router.post("/",handle);
  router.patch("/:id",handle);
  router.delete("/:id",handle);
  return router;
}
module.exports={buildPromotionRouter,schemas,promotions};
