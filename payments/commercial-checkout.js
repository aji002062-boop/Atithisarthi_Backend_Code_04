"use strict";
const { env } = require("../config/env");
const { readSaasConfig } = require("../saas/config");
const { supabase } = require("../utils/supabase");
const { withTenantTransaction } = require("../utils/tenant-database");
const { getPaymentGatewayConfig } = require("../utils/payment-gateway");

// "cash" is the existing database decision for a published, entitled food
// website with owner-approved ordering. It never authorizes a merchant alone.
function productionMerchantRuntime() {
  const config = getPaymentGatewayConfig();
  const saas = readSaasConfig();
  return env.isProduction && env.authRbacEnforcementEnabled && env.authSessionIssuanceEnabled &&
    env.authRefreshCookieSecure && env.perHotelPaymentGatewayEnabled &&
    env.perHotelPaymentGatewayRequireExplicitPolicy && env.paymentWebhookWorkerEnabled &&
    saas.controlPlaneEnabled && saas.entitlementEnforcementEnabled && config.enabled &&
    config.provider === "razorpay" && config.currency === "INR" &&
    config.razorpay.apiBaseUrl === "https://api.razorpay.com/v1";
}

async function currentRelease(scope) {
  if (!productionMerchantRuntime()) return false;
  const {data,error}=await supabase.from("hotels").select("sh_guest_release")
    .eq("tenant_id",scope.tenantId).eq("id",scope.propertyId).eq("slug",scope.propertySlug).maybeSingle();
  if (error) throw error;
  return data?.sh_guest_release === "cash";
}

async function status(client) {
  return (await client.query("select * from public.task5_get_property_gateway_status()")).rows[0];
}

async function lockGateway(client,scope) {
  await client.query("select pg_advisory_xact_lock(hashtextextended($1,0))",
    ["gateway:"+scope.tenantId+":"+scope.propertyId]);
  return status(client);
}

function merchantReady(row) {
  return row?.resolution_mode==="PER_PROPERTY" && row.mode==="LIVE" && row.account_status==="ACTIVE" &&
    row.configured===true && row.secret_configured===true && row.webhook_configured===true &&
    !!row.webhook_ref && !!row.gateway_account_id && !!row.merchant_ref && !!row.credential_ref &&
    /^rzp_live_[A-Za-z0-9]+$/.test(row.key_id);
}

// Never return the private status row (including its unmasked ID) to guests.
async function guestCheckout(scope,release,settings) {
  if (release==="legacy" && !env.perHotelPaymentGatewayRequireExplicitPolicy) return undefined;
  if (!settings.customerOrderingEnabled || !settings.secureOnlinePaymentEnabled ||
      !["cash","legacy"].includes(release) || !env.perHotelPaymentGatewayEnabled) return false;
  if (release==="cash" && !productionMerchantRuntime()) return false;
  try {
    const row=await withTenantTransaction(scope,status,{readOnly:true});
    return release==="cash" ? merchantReady(row) : row?.mode==="TEST" &&
      row.resolution_mode==="PER_PROPERTY" && row.account_status==="ACTIVE" && row.webhook_configured===true;
  } catch { return false; }
}

function matchesCheckout(release,binding,current) {
  if (release==="legacy") return binding?.mode!=="LIVE" && !binding?.adapter?.publicKeyId?.startsWith("rzp_live_");
  return release==="cash" && binding?.kind==="PER_PROPERTY" && binding.mode==="LIVE" &&
    !!binding.gatewayAccountId && binding.gatewayAccountId===current?.gatewayAccountId &&
    binding.adapter?.publicKeyId?.startsWith("rzp_live_") && binding.adapter.merchantRef===current.adapter.merchantRef &&
    binding.adapter.credentialRef===current.adapter.credentialRef;
}
module.exports={productionMerchantRuntime,currentRelease,merchantReady,guestCheckout,matchesCheckout,status,lockGateway};
