"use strict";

const express = require("express");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const rateLimit = require("express-rate-limit");
const { readSaasConfig } = require("./config");
const { createSaasStore } = require("./store");
const { parseCommand, ownerSchema, READ_OPERATIONS } = require("./protocol");
const { z } = require("zod");
const scopeRead = z.object({
  view: z.enum(["onboarding","subscriptions","domains","usage","support","audit"]),
  tenantId: z.string().uuid().optional()
}).strict();
const { createMockBillingAdapter } = require("./mock-billing-adapter");

function task8Error(code, status = 403) { return Object.assign(new Error(code), { code, status }); }

function safeFailure(error) {
  // Only exact application error identifiers can influence the public response.
  const sqlApplicationCode = error?.code === "P0001" && /^TASK8_[A-Z_]+$/.test(String(error?.message || "")) ? error.message : "";
  const code = sqlApplicationCode || String(error?.code || "");
  if (["TASK8_PLATFORM_PENDING","TASK8_PLATFORM_SCOPE","TASK8_DOMAIN_CONFLICT"].includes(code))
    return {status:409,code,message:"Check this property's address and eligibility before retrying."};
  if (["TASK8_SIGNED_EVIDENCE_REQUIRED","TASK8_MOCK_SIGNATURE_INVALID"].includes(code)) return {status:403,code,message:"Signed test payment evidence is required."};
  if (error?.name === "ZodError" || ["22023", "22P02", "23514", "23503"].includes(code) || ["TASK8_INPUT_INVALID", "TASK8_INVALID_FIELDS"].includes(code)) return { status: 400, code: "TASK8_INPUT_INVALID", message: "Check the configuration fields and try again." };
  if (code === "TASK8_ENROLLMENT_CONFLICT") return {status:409,code,message:"The property or its owner has changed. Refresh and review the enrollment again."};
  if (code === "TASK8_WEBSITE_MENU_EMPTY") return {status:409,code,message:"Publish a category with an available dish on the website, or switch website orders off in Release settings."};
  if (code === "TASK8_RELEASE_PENDING") return {status:409,code,message:"Check the selected hostname, current subscription, DNS, TLS and deployed website before release."};
  if (["TASK8_DNS_MISSING","TASK8_DNS_REQUIRED"].includes(code)) return {status:409,code,message:"Check the TXT challenge for this hostname. Allow time for DNS updates."};
  if (code === "23505" && error.constraint === "private_receipt_reference") return {status:409,code:"TASK8_RECEIPT_CONFLICT",message:"This receipt was already recorded. Check invoice history."};
  if (code === "TASK8_OPEN_STAYS_CONFLICT") return {status:409,code,message:"Resolve open bookings before turning off room booking."};
  if (["23505", "40001", "40P01"].includes(code) || /CONFLICT|REVISION|IDEMPOTENCY/.test(code)) return { status: 409, code: "TASK8_CONFLICT", message: "This request conflicts with saved data. Reload the latest configuration before retrying." };
  if (/^TASK8_(?:INVALID|.*_INVALID|.*_REQUIRED|.*_NOT_APPLICABLE)$/.test(code) && !/STEPUP|GRANT|SESSION|AUTH/.test(code)) return { status: 400, code: "TASK8_INPUT_INVALID", message: "Check the configuration fields and try again." };
  if (["42P01", "42883", "3F000"].includes(code)) return { status: 503, code: "TASK8_SCHEMA_UNAVAILABLE", message: "The control-plane database package has not been installed in this environment." };
  if (code === "TASK8_PLAN_CHANGE_DEFER_UNTIL_PERIOD_END") return {status:409,code,message:"Change or renew this plan after the accepted period ends."};
  if (code === "TASK8_PLAN_BELOW_USAGE") return {status:409,code,message:"This plan cannot cover the existing rooms, staff, properties or outlets."};
  if (code === "TASK8_TRIAL_ALREADY_USED_OR_UNAVAILABLE") return {status:409,code,message:"This trial is unavailable or has already been used."};
  if (["42501", "P0001"].includes(code)) return { status: 403, code: "TASK8_ACTION_REJECTED", message: "This action was rejected. Check your scope, recent authentication and readiness requirements." };
  if (/^TASK8_[A-Z_]+$/.test(code)) return { status: code === "TASK8_DISABLED" ? 503 : (error.status || 403), code, message: code === "TASK8_DISABLED" ? "The SaaS control plane is disabled in this environment." : "This request is not authorized or its requirements are incomplete." };
  return { status: 500, code: "TASK8_UNAVAILABLE", message: "The control plane could not complete the request. Retry using the same request identity." };
}

function createSaasRouter({ sessions = require("../utils/auth-session"), store = createSaasStore(), config = readSaasConfig, allowedOrigins = [],
  compare = bcrypt.compare, hash = bcrypt.hash, credentialSecret = () => require("../config/env").env.refreshTokenHmacSecret,
  // Count all failed attempts and writes against the original budget. A full
  // onboarding also needs many successful reads of the newly saved draft.
  limiter = rateLimit({ windowMs: 15 * 60000, limit: 60, standardHeaders: true, legacyHeaders: false,
    skipSuccessfulRequests: true, requestWasSuccessful: (req, res) => res.locals.saasRead === true && res.statusCode === 200 }),
  readLimiter = rateLimit({ windowMs: 15 * 60000, limit: 60, standardHeaders: true, legacyHeaders: false }),
  stepupLimiter = rateLimit({ windowMs: 15 * 60000, limit: 8, standardHeaders: true, legacyHeaders: false }) } = {}) {
  const router = express.Router();
  const guarded = handler => async (req, res) => {
    try { return await handler(req, res); }
    catch (error) { const failure = safeFailure(error); return res.status(failure.status).json({ success: false, code: failure.code, message: failure.message }); }
  };
  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!config().controlPlaneEnabled) return res.status(503).json({ success: false, code: "TASK8_DISABLED", message: "The SaaS control plane is disabled in this environment." });
    return next();
  });
  router.use(limiter);
  router.use(async (req, res, next) => {
    try {
      const header = String(req.headers.authorization || "");
      if (!header.startsWith("Bearer ")) throw task8Error("TASK8_SESSION_REQUIRED", 401);
      const decoded = await sessions.verifyAccessToken(header.slice(7).trim());
      if (decoded.principal_type !== "platform_admin") throw task8Error("TASK8_PLATFORM_REQUIRED");
      const principal = await sessions.validateSession(decoded, {workspace:true});
      sessions.assertAccessPrincipalBinding(decoded, principal);
      if (principal.principal_type !== "platform_admin") throw task8Error("TASK8_PLATFORM_REQUIRED");
      req.authPrincipal = Object.freeze({ ...principal });
      req.authSession = Object.freeze({ session_id: String(principal.session_id), version: String(principal.version) });
      return next();
    } catch (error) { return res.status(error.status || 401).json({ success: false, code: "TASK8_SESSION_REQUIRED", message: "A current platform administrator session is required." }); }
  });

  router.use((req, res, next) => {
    if ((req.method === "GET" && ["/overview","/portfolio","/security","/revenue","/billing"].includes(req.path)) ||
        (req.method === "POST" && ["/scope","/staff-access","/document"].includes(req.path)) ||
        (req.method === "POST" && req.path === "/command" && READ_OPERATIONS.has(req.body?.operation))) {
      res.locals.saasRead = true;
      return readLimiter(req, res, next);
    }
    return next();
  });

  async function reauthenticate(req, password) {
    const candidate = await sessions.getAdminLoginPrincipal(req.authPrincipal.email);
    if (!candidate || String(candidate.principal_id) !== String(req.authPrincipal.principal_id) ||
      !(await compare(password, candidate.password_hash))) throw task8Error("TASK8_REAUTHENTICATION_FAILED", 401);
  }

  if (process.env.SERVEHOTELS_CONNECTED_LOCAL === "true") {
    const local = require("./private-owner");
    router.post("/private-owner", stepupLimiter, guarded(async (req,res) => {
      if (!local.localRequest(req) || !local.forSlug(req.body?.slug)) throw task8Error("TASK8_PRIVATE_SCOPE_DENIED");
      if (req.body.action === "stop") {
        local.stop();
        return res.json({success:true,data:{active:false}});
      }
      if (req.body.action !== "start" || typeof req.body.password !== "string" ||
          req.body.password.length > 256) throw task8Error("TASK8_INPUT_INVALID",400);
      await reauthenticate(req, req.body.password);
      const claims = sessions.verifyAccessToken(req.headers.authorization.slice(7).trim());
      const data = await local.activate(req, claims.exp * 1000);
      res.json({success:true,data});
    }));
  }

  router.get("/overview", guarded(async (req, res) => res.json({ success: true, data: store.workspace ? {...await store.workspace(req), scopedTabs: !!store.readScope} : await store.execute(req, { operation: "overview", payload: {} }),
    safety: { productionActivationEnabled: false, providerBillingEnabled: false, notificationDeliveryEnabled: false } })));
  router.get("/security",guarded(async(req,res)=>{
    const data=await require("./founder-security").createSecurity({sessions}).account(req);
    res.json({success:true,data});
  }));
  router.post("/security",stepupLimiter,guarded(async(req,res)=>{
    const data=await require("./founder-security").createSecurity({sessions}).account(req,req.body||{});
    if(req.body.action==="password") sessions.clearRefreshCookie(res,sessions.PRINCIPAL_PLATFORM_ADMIN);
    res.json({success:true,data});
  }));
  router.get("/revenue",guarded(async(req,res)=>{
    const {year}=z.object({year:z.string().regex(/^20\d\d$/)}).strict().parse(req.query);
    const data=await store.revenue(req,Number(year));
    if(!data || data.months?.length!==12)throw task8Error("TASK8_UNAVAILABLE",503);
    res.json({success:true,data});
  }));
  const billing=require("./subscription-gst");
  router.get("/billing",guarded(async (req,res)=>{
    const data=await store.legalBilling(req,billing.scope.parse(req.query));
    res.json({success:true,data:{...data,states:billing.states}});
  }));
  router.post("/billing",stepupLimiter,guarded(async (req,res)=>{
    const {password,...input}=billing.parse(req.body);
    await reauthenticate(req,password);
    const data=await store.legalBilling(req,input);
    res.json({success:true,data:{...data,states:billing.states}});
  }));
  router.post("/document",guarded(async(req,res)=>{
    const scope=z.discriminatedUnion("kind",[
      z.object({kind:z.literal("invoice"),tenantId:z.string().uuid(),invoiceId:z.string().uuid(),copy:z.literal("supplier").optional()}).strict(),
      z.object({kind:z.literal("preview"),tenantId:z.string().uuid(),planVersionId:z.string().uuid().optional()}).strict(),
      z.object({kind:z.literal("handover"),tenantId:z.string().uuid()}).strict()
    ]).parse(req.body);
    let record;
    if(scope.kind==="preview"){
      const profile=await store.legalBilling(req,scope);
      let plan;
      if(scope.planVersionId){
        const plans=await store.execute(req,{operation:"plans.list",payload:{}});
        plan=plans?.plans?.find(p=>p.planVersionId===scope.planVersionId);
        if(!plan)throw task8Error("TASK8_GST_RATE",409);
      }
      record=billing.preview(profile,plan);
    }else{
      record=await store.founderDocument(req,scope);
      if(record?.kind!==scope.kind)throw task8Error("TASK8_DOCUMENT_SCOPE");
      if(scope.copy==="supplier"){
        if(!record.gst)throw task8Error("TASK8_DOCUMENT_SCOPE");
        record.duplicate=true;
      }
    }
    const pdf=await require("./founder-documents").render(record);
    res.json({success:true,data:{pdf:pdf.toString("base64"),serial:record.gst?.serial}});
  }));
  router.get("/portfolio",guarded(async (req,res)=>{
    const before=performance.now();
    const data=await store.portfolio(req);
    if(!Array.isArray(data?.clients))throw task8Error("TASK8_UNAVAILABLE",503);
    res.set("Cache-Control","private, no-store");
    res.json({success:true,data:{...data,queryMs:Math.round(performance.now()-before),
      memoryBytes:process.memoryUsage().rss,uptime:Math.trunc(process.uptime())}});
  }));
  router.post("/staff-access",guarded(async(req,res)=>{
    const target=z.object({tenantId:z.string().uuid(),propertyId:z.string().regex(/^[1-9]\d{0,18}$/)
      .refine(v=>BigInt(v)<=9223372036854775807n)}).strict().parse(req.body);
    const data=require("../utils/staff-jobs").directory(await store.staffAccess(req,target));
    return res.json({success:true,data});
  }));
  router.post("/scope", guarded(async (req, res) => {
    if (!store.readScope) throw task8Error("TASK8_DISABLED",503);
    const result = await store.readScope(req, scopeRead.parse(req.body));
    if (!Array.isArray(result?.listing?.tenants)) throw task8Error("TASK8_UNAVAILABLE",503);
    res.json({success:true, data:result});
  }));
  router.post("/command", guarded(async (req, res) => {
    const command = parseCommand(req.body);
    if (command.payload.release?.action === "publish" && (command.payload.release.commercialActivation !== true || config().entitlementEnforcementEnabled !== true)) {
      throw task8Error("TASK8_PRODUCTION_ACTIVATION_FORBIDDEN",403);
    }
    // Payment evidence must pass the signed test-only adapter below.
    if (command.operation === "payments.record") throw task8Error("TASK8_SIGNED_EVIDENCE_REQUIRED");
    await require("./domain-proof").bindDomainProof(store,req,command);
    if (command.payload.release?.action === "publish") {
      command.publicationProof = await require("./release-check").preparePublication(store,req,command,{allowedOrigins,dynamicOrigins:true});
    }
    const data = await store.execute(req, command);
    if(command.operation==="domains.verify" && command.payload.simulation===false && data?.ownershipVerified===true) {
      const observation=await require("./release-check").inspectDomain(store,req,command,data).catch(()=>null);
      return res.json({success:true,data:{...data,observation}});
    }
    if (command.operation === "lifecycle.transition" && data?.propertySlug) {
      if (!command.payload.operations) require("../utils/hotel-ordering-settings").invalidateHotelOrderingSettings(data.propertySlug);
      const {invalidateCachedPublicRoutePrefix} = require("../utils/public-route-cache");
      for (const kind of ["hotel","menu","gallery","testimonials","popup-notification","rooms"]) {
        invalidateCachedPublicRoutePrefix(kind+":"+data.propertySlug+":");
      }
    }
    if (command.operation === "lifecycle.transition" && command.payload.operations && data?.settingsSlug) {
      require("../utils/hotel-ordering-settings").invalidateHotelOrderingSettings(data.settingsSlug);
    }
    return res.json({ success: true, data });
  }));
  router.post("/release-check",guarded(async (req,res)=>{
    const payload=z.object({tenantId:z.string().uuid()}).strict().parse(req.body);
    const detail=await store.execute(req,{operation:"tenants.get",payload});
    return res.json({success:true,data:await require("./release-check").releaseReadiness(detail,payload.tenantId,allowedOrigins,true)});
  }));
  router.post("/platform-site",stepupLimiter,guarded(async (req,res)=>{
    const sites = require("./platform-site");
    if(typeof req.body?.label==="string" && !require("./platform-name").platformName(req.body.label.trim().toLowerCase()+".servehotels.xyz"))
      throw task8Error("TASK8_PLATFORM_NAME",400);
    const {password,...selection} = sites.input.parse(req.body);
    await reauthenticate(req,password);
    const data = await sites.provision(store,req,selection);
    return res.json({success:true,data});
  }));
  router.post("/preview-terms",stepupLimiter,guarded(async (req,res)=>{
    const {password,...selection}=require("./term-rehearsal").input.parse(req.body);
    await reauthenticate(req,password);
    const result=await store.previewTerms(req,selection);
    const data=selection.includeGst?await require("./gst-rehearsal").response(result):result;
    return res.json({success:true,data});
  }));
  router.post("/test-billing-evidence", guarded(async (req, res) => {
    const input = req.body;
    if (!input || typeof input !== "object" || Object.keys(input).sort().join(",") !== "event,idempotencyKey,signature,stepupToken") throw task8Error("TASK8_INPUT_INVALID", 400);
    const adapter = createMockBillingAdapter(process.env.TASK8_MOCK_BILLING_SIGNING_SECRET);
    let payload;
    try { payload = adapter.verifyEvidence(input.event, input.signature); }
    catch (error) {
      if (error.message === "TASK8_MOCK_SIGNATURE_INVALID") throw task8Error("TASK8_MOCK_SIGNATURE_INVALID");
      throw error;
    }
    const command = parseCommand({ operation: "payments.record", payload, idempotencyKey: input.idempotencyKey, stepupToken: input.stepupToken });
    return res.json({ success: true, data: await store.execute(req, command), providerVerified: false, customerCharged: false });
  }));
  router.post("/step-up", stepupLimiter, guarded(async (req, res) => {
    const command = parseCommand(req.body, { stepup: true });
    if (command.payload.release?.action === "publish" && (command.payload.release.commercialActivation !== true || config().entitlementEnforcementEnabled !== true)) {
      throw task8Error("TASK8_PRODUCTION_ACTIVATION_FORBIDDEN",403);
    }
    await reauthenticate(req, command.password);
    await require("./domain-proof").bindDomainProof(store,req,command);
    return res.json({ success: true, data: await store.stepup(req, { operation: command.operation, payload: command.payload }) });
  }));
  router.post("/owner-recovery", stepupLimiter, guarded(async (req,res) => {
    const {tenantId,propertyId,password} = require("./protocol").recoverySchema.parse(req.body);
    await reauthenticate(req,password);
    const code = crypto.randomBytes(24).toString("base64url");
    const recoveryDigest = crypto.createHash("sha256").update(code).digest("hex");
    const payload = {tenantId,propertyId,recoveryDigest};
    const proof = await store.stepup(req,{operation:"owner.assign",payload});
    const result = await store.issueOwnerRecovery(req,payload,proof.token);
    return res.json({success:true,data:{expiresAt:result.expiresAt,code}});
  }));
  router.post("/owners", stepupLimiter, guarded(async (req, res) => {
    const input = ownerSchema.parse(req.body);
    await reauthenticate(req, input.password);
    const secret = String(credentialSecret() || "");
    if (secret.length < 32) throw task8Error("TASK8_CREDENTIAL_BINDING_UNAVAILABLE", 503);
    const credentialDigest = crypto.createHmac("sha256", secret).update(JSON.stringify(["owner-setup-v2", input.tenantId, input.propertyId, input.displayName, input.idempotencyKey])).digest("hex");
    const payload = { tenantId: input.tenantId, propertyId: input.propertyId, displayName: input.displayName, credentialDigest };
    const proof = await store.stepup(req, { operation: "owner.register", payload });
    // No default login PIN exists. Only the verified owner can set it via the one-time flow.
    const bcryptHash = await hash("disabled:" + crypto.randomBytes(32).toString("base64url"), 12);
    return res.json({ success: true, data: await store.registerOwner(req, { ...payload, bcryptHash, idempotencyKey: input.idempotencyKey, stepupToken: proof.token }) });
  }));
  return router;
}

module.exports = { createSaasRouter, safeFailure };
