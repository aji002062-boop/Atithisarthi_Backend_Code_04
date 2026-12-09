"use strict";

// Configuration checks only. No credential values leave this function.
function productionGatewayChecks({ razorpayKeyId, razorpayKeySecret, razorpayWebhookSecret, razorpayApiBaseUrl }) {
  const webhookPresent = typeof razorpayWebhookSecret === "string" && razorpayWebhookSecret.trim() !== "";
  const key = String(razorpayKeyId || "");
  return {
    key: /^rzp_live_[A-Za-z0-9]+$/.test(key) ? "" :
      (key.startsWith("rzp_test_") ? "test_payment_key_in_production" : "invalid_production_payment_key"),
    webhook: !webhookPresent ? "missing_payment_webhook_secret" :
      (razorpayWebhookSecret === razorpayKeySecret || razorpayWebhookSecret === key ? "payment_webhook_secret_reused" : ""),
    endpoint: String(razorpayApiBaseUrl).replace(/\/$/, "") === "https://api.razorpay.com/v1" ?
      "" : "unexpected_production_payment_endpoint"
  };
}

module.exports = { productionGatewayChecks };
