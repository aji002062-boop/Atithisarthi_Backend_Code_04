"use strict";

const express = require("express");
const { env } = require("../config/env");
const commercial = require("../payments/commercial-checkout");
const {owner,ownerDigest}=require("../payments/owner-review");
const bcrypt=require("bcryptjs");
const {rateLimit}=require("express-rate-limit");
const { supabase } = require("../utils/supabase");
const { fetchHotelOrderingSettings } = require("../utils/hotel-ordering-settings");
const { requireStaffAuth } = require("../middleware/require-staff-auth");
const { validateBody } = require("../validators/common");
const {
  gatewayConfigureSchema,
  gatewayEnabledSchema,
  gatewayResolutionSchema,
  gatewayTestConnectionSchema
} = require("../validators/payment-gateway-admin");
const { getTenantRequestScope } = require("../utils/tenant-request-context");
const { withTenantTransaction } = require("../utils/tenant-database");
const { WebhookInboxStore } = require("../payments/webhook-inbox-store");
const { resolvePaymentGateway, PURPOSES } = require("../payments/payment-gateway-resolver");
const {
  createRazorpayCredentialAdapter,
  getPaymentGatewayConfig
} = require("../utils/payment-gateway");
const {
  classifyGatewayAdminError
} = require("../payments/payment-gateway-admin-errors");

const router = express.Router();
router.use(requireStaffAuth);
router.use(rateLimit({windowMs:900000,limit:6,standardHeaders:true,legacyHeaders:false,
  skip:req=>req.method!=="PUT" && !(req.method==="PATCH" && req.body?.enabled===true),
  keyGenerator:req=>"merchant:"+req.authPrincipal?.principal_id,
  message:{success:false,message:"Too many gateway changes. Wait 15 minutes."}}));
const {readGatewayEvidence,verifiedTestCycle}=require("../payments/gateway-evidence");
async function reviewAccount(row) {
  return {...safeStatus(row),accountId:row.gateway_account_id,
    unlinked:await new WebhookInboxStore(supabase).countUnlinked(row)};
}
require("../payments/owner-review").registerReview(router, async scope => {
  const [gateway, settings] = await Promise.all([
    readInternalStatus(scope).then(reviewAccount),
    fetchHotelOrderingSettings(scope.propertySlug, { supabaseClient: supabase })
  ]);
  return { ...gateway, checkoutOff: settings.secureOnlinePaymentEnabled === false };
});

function firstRow(result) {
  return Array.isArray(result?.rows) ? (result.rows[0] || null) : null;
}

function actorRef(req) {
  return `hotel_staff:${String(req.authPrincipal?.principal_id || req.staffUser?.sub || "unknown").slice(0, 160)}`;
}

function clearSubmittedSecrets(req) {
  for (const target of [req?.validatedBody, req?.body]) {
    if (!target || typeof target !== "object") continue;
    if (Object.prototype.hasOwnProperty.call(target, "keySecret")) target.keySecret = "";
    if (Object.prototype.hasOwnProperty.call(target, "webhookSecret")) target.webhookSecret = "";
    if (Object.prototype.hasOwnProperty.call(target, "currentPin")) target.currentPin = "";
  }
}

async function confirmOwner(req) {
  const pin=req.validatedBody.currentPin;
  if (!pin) return false;
  try {
    const scope=owner(req);
    const digest=await withTenantTransaction(scope,c=>ownerDigest(c,scope),{readOnly:true});
    return await bcrypt.compare(pin,digest);
  } catch { return false; }
}

async function assertModeAllowed(mode, keyId,scope) {
  const normalizedMode = String(mode || "").toUpperCase();
  if ((normalizedMode === "TEST" && !String(keyId).startsWith("rzp_test_")) ||
      (normalizedMode === "LIVE" && !String(keyId).startsWith("rzp_live_"))) {
    const error = new Error("Credential mode does not match the key ID");
    error.code = "GATEWAY_MODE_MISMATCH";
    error.httpStatus = 400;
    throw error;
  }
  if (normalizedMode === "LIVE" && !(await commercial.currentRelease(scope))) {
    const error = new Error("Live credentials require production approval");
    error.code = "LIVE_GATEWAY_REFUSED";
    error.httpStatus = 409;
    throw error;
  }
}

function transientAdapter({ keyId, keySecret, merchantRef = "TEST_CONNECTION", credentialRef = "TEST_CONNECTION" }) {
  const config = getPaymentGatewayConfig();
  return createRazorpayCredentialAdapter({
    merchantRef,
    credentialRef,
    keyId,
    keySecret,
    apiBaseUrl: config.razorpay.apiBaseUrl,
    timeoutMs: config.razorpay.timeoutMs,
    currency: config.currency
  });
}

function safeStatus(row = {}) {
  return {
    provider: "razorpay",
    configured: row.configured === true,
    resolutionMode: String(row.resolution_mode || "LEGACY_GLOBAL"),
    mode: row.mode || null,
    status: row.account_status || null,
    merchantRef: row.merchant_ref || null,
    credentialRef: row.credential_ref || null,
    keyIdMasked: row.key_id_masked || null,
    secretConfigured: row.secret_configured === true,
    webhookConfigured: row.webhook_configured === true,
    perHotelFeatureEnabled: env.perHotelPaymentGatewayEnabled === true,
    explicitPolicyRequired:
      env.perHotelPaymentGatewayRequireExplicitPolicy === true,
    liveConfigurationAllowed: row.liveAllowed===true,
    webhookPath: row.webhook_ref
      ? `/api/payments/webhook/razorpay/${row.webhook_ref}`
      : null
  };
}

async function readInternalStatus(scope) {
  const [row,liveAllowed]=await Promise.all([
    withTenantTransaction(scope,commercial.status,{readOnly:true}),commercial.currentRelease(scope)
  ]);
  return {...row,liveAllowed};
}

async function lockGateway(client,scope) {
  await client.query("select pg_advisory_xact_lock(hashtextextended($1,0))",
    ["gateway:"+scope.tenantId+":"+scope.propertyId]);
  return commercial.status(client);
}

function handleAdminError(res, error) {
  const { code, status, message } = classifyGatewayAdminError(error);
  return res.status(status).json({
    success: false,
    code,
    message
  });
}

router.get("/", async (req, res) => {
  try {
    const status = await readInternalStatus(getTenantRequestScope(req));
    return res.json({ success: true, gateway: safeStatus(status) });
  } catch (error) {
    return handleAdminError(res, error);
  }
});

router.post("/test-connection", validateBody(gatewayTestConnectionSchema), async (req, res) => {
  try {
    if (req.validatedBody.useSavedTestAccount) {
      const scope = getTenantRequestScope(req);
      const current = await readInternalStatus(scope);
      const unavailable = () => res.status(409).json({
        success: false, code: "PROPERTY_TEST_NOT_READY",
        message: "Select an active property TEST gateway before checking the saved connection."
      });
      if (current?.resolution_mode !== "PER_PROPERTY" || current.mode !== "TEST" ||
          current.account_status !== "ACTIVE" || !current.credential_ref) return unavailable();
      const { kind, mode, adapter } = await resolvePaymentGateway({
        tenantId: scope.tenantId, propertyId: scope.propertyId,
        provider: "razorpay", purpose: PURPOSES.NEW_PAYMENT
      });
      if (kind !== "PER_PROPERTY" || mode !== "TEST" || adapter.credentialRef !== current.credential_ref ||
          adapter.merchantRef !== current.merchant_ref) return unavailable();
      await adapter.testConnection();
      return res.json({ success: true, mode, provider: "razorpay", checkedAt: new Date().toISOString() });
    }
    const { mode, keyId, keySecret } = req.validatedBody;
    await assertModeAllowed(mode, keyId,getTenantRequestScope(req));
    await transientAdapter({ keyId, keySecret }).testConnection();
    return res.json({
      success: true,
      provider: "razorpay",
      mode,
      checkedAt: new Date().toISOString()
    });
  } catch (error) {
    return handleAdminError(res, error);
  } finally {
    clearSubmittedSecrets(req);
  }
});

router.put("/", validateBody(gatewayConfigureSchema), async (req, res) => {
  try {
    const scope = getTenantRequestScope(req);
    const { provider, mode, keyId, keySecret, webhookSecret } = req.validatedBody;
    await assertModeAllowed(mode, keyId,scope);
    if (webhookSecret === keySecret || webhookSecret === keyId) {
      return res.status(400).json({ success: false, message: "Use a separate webhook secret." });
    }
    const existing = await readInternalStatus(scope);
    const switching = existing?.configured && existing.mode !== mode;
    if (switching && mode !== "LIVE") {
      return res.status(409).json({ success: false, message: "A live account cannot be replaced with test keys." });
    }
    if (mode==="TEST" && existing.liveAllowed && !existing.configured) {
      return res.status(409).json({success:false,message:"Set up LIVE keys for commercial orders. TEST checkout is unavailable on a published site."});
    }
    if (mode === "LIVE") {
      const settings = await fetchHotelOrderingSettings(scope.propertySlug, { supabaseClient: supabase });
      if (!existing.liveAllowed || settings.secureOnlinePaymentEnabled !== false || !req.validatedBody.confirmLive ||
          (existing.configured && (existing.resolution_mode !== "PER_PROPERTY" ||
            (switching && existing.account_status !== "ACTIVE")))) {
        return res.status(409).json({ success: false,
          message: "Verify property routing, turn off Secure Online Payment and confirm the live account first." });
      }
      if (!await confirmOwner(req)) return res.status(403).json({success:false,message:"Current owner PIN required."});
    }
    const adapter = transientAdapter({
      keyId,
      keySecret,
      merchantRef: existing?.merchant_ref || "PENDING_PROPERTY_MERCHANT",
      credentialRef: existing?.credential_ref || "PENDING_PROPERTY_CREDENTIAL"
    });
    await adapter.testConnection();

    let continuityVerified = false;
    // TEST and LIVE have separate account rows. Only a rotation within the
    // same environment may use an earlier order as proof of continuity.
    if (!switching && existing?.configured && existing?.credential_ref) {
      const continuity = await withTenantTransaction(scope, async (client) => firstRow(await client.query(
        `select provider_order_id, provider_payment_id, expected_amount_minor, currency, status
           from public.payment_intents
          where gateway_account_id = $1
            and tenant_id = $2 and property_id = $3 and hotel_slug = $4
            and provider = 'razorpay' and merchant_ref = $5
            and provider_order_id is not null
          order by (status = 'PAID') desc, created_at desc, id desc
          limit 1`,
        [existing.gateway_account_id, scope.tenantId, scope.propertyId, scope.propertySlug, existing.merchant_ref]
      )), { readOnly: true });
      if (!continuity?.provider_order_id) {
        const error = new Error("Rotation continuity evidence is unavailable");
        error.code = "GATEWAY_ROTATION_CONTINUITY_UNAVAILABLE";
        throw error;
      }
      try {
        await adapter.verifyAccountOrder(continuity);
        continuityVerified = true;
      } catch {
        const error = new Error("Rotation continuity verification failed");
        error.code = "GATEWAY_ROTATION_CONTINUITY_FAILED";
        throw error;
      }
    }

    const gateway = switching ? await reviewAccount(existing) : null;
    const stored=await withTenantTransaction(scope, async client => {
      const locked=await lockGateway(client,scope);
      if (!locked || locked.credential_ref!==existing.credential_ref || locked.mode!==existing.mode ||
          locked.resolution_mode!==existing.resolution_mode) return false;
      if (mode==="LIVE") {
        const off=await client.query(`select 1 from public.hotel_ordering_settings
          where tenant_id=$1 and property_id=$2 and hotel_slug=$3 and not secure_online_payment_enabled`,
          [scope.tenantId,scope.propertyId,scope.propertySlug]);
        if (!off.rows.length) return false;
      }
      if (switching) {
        const current=firstRow(await client.query(`
          select g.* from public.task5_get_property_gateway_status() g
          where exists(select 1 from public.hotel_ordering_settings o
            where o.tenant_id=$1 and o.property_id=$2 and o.hotel_slug=$3 and not o.secure_online_payment_enabled)`,
          [scope.tenantId,scope.propertyId,scope.propertySlug]));
        if (current?.gateway_account_id!==gateway.accountId || current?.credential_ref!==gateway.credentialRef ||
          current?.account_status!=="ACTIVE" || current.resolution_mode!=="PER_PROPERTY" || current.mode!=="TEST" ||
          !verifiedTestCycle(gateway,await readGatewayEvidence(client,scope,gateway))) return false;
      }
      await client.query(
      `select * from public.task5_configure_property_gateway_staged(
        $1, $2, $3, $4, $5, $6, $7, $8, $9
      )`,
      [
        provider, mode, keyId, keySecret, webhookSecret, actorRef(req),
        mode + "_CONNECTION_OK", continuityVerified,
        switching ? null : existing?.credential_ref || null
      ]);
      if (mode==="LIVE") {
        if (existing.resolution_mode!=="PER_PROPERTY")
          await client.query("select public.task5_set_property_gateway_resolution('PER_PROPERTY',$1)",[actorRef(req)]);
        // Keep the new key and its new webhook staged together. Never expose
        // a window for guest checkout between the two status changes.
        await client.query("select public.task5_set_property_gateway_enabled(false,$1)",[actorRef(req)]);
      }
      return true;
    });
    if (!stored) return res.status(409).json({success:false,
      message:"Verify the TEST capture and processed refund webhooks and resolve outstanding payments and refunds first."});
    const updated = await readInternalStatus(scope);
    return res.status(existing?.configured ? 200 : 201).json({
      success: true,
      gateway: safeStatus(updated)
    });
  } catch (error) {
    return handleAdminError(res, error);
  } finally {
    clearSubmittedSecrets(req);
  }
});

router.patch("/enabled", validateBody(gatewayEnabledSchema), async (req, res) => {
  try {
    const scope = getTenantRequestScope(req);
    const {enabled,credentialRef,confirmWebhook}=req.validatedBody;
    const before=await readInternalStatus(scope);
    if (enabled && before.mode==="LIVE") {
      if (!before.liveAllowed || !confirmWebhook || !before.webhook_configured ||
          !credentialRef || credentialRef!==before.credential_ref || !await confirmOwner(req))
        return res.status(403).json({success:false,message:"Check commercial approval, LIVE webhook and current owner PIN."});
    }
    const saved=await withTenantTransaction(scope, async client=>{
      const locked=await lockGateway(client,scope);
      if (locked.mode!==before.mode || locked.credential_ref!==before.credential_ref) return false;
      await client.query("select public.task5_set_property_gateway_enabled($1, $2)",[enabled,actorRef(req)]);
      return true;
    });
    if (!saved) return res.status(409).json({success:false,message:"Gateway changed. Refresh before continuing."});
    return res.json({ success: true, gateway: safeStatus(await readInternalStatus(scope)) });
  } catch (error) {
    return handleAdminError(res, error);
  } finally {
    clearSubmittedSecrets(req);
  }
});

router.patch("/resolution", validateBody(gatewayResolutionSchema), async (req, res) => {
  try {
    const resolutionMode = req.validatedBody.resolutionMode;
    if (resolutionMode === "PER_PROPERTY" && !env.perHotelPaymentGatewayEnabled) {
      const error = new Error("Per-property gateway rollout is disabled");
      error.code = "PER_HOTEL_GATEWAY_FEATURE_DISABLED";
      error.httpStatus = 409;
      throw error;
    }
    const scope = getTenantRequestScope(req);
    const saved=await withTenantTransaction(scope, async client=>{
      if ((await lockGateway(client,scope)).mode==="LIVE") return false;
      await client.query("select public.task5_set_property_gateway_resolution($1, $2)",[resolutionMode,actorRef(req)]);
      return true;
    });
    if (!saved) return res.status(409).json({success:false,message:"LIVE funds must stay on this property's account."});
    return res.json({ success: true, gateway: safeStatus(await readInternalStatus(scope)) });
  } catch (error) {
    return handleAdminError(res, error);
  }
});

module.exports = router;
