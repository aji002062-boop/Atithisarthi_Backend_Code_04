"use strict";

// Configuration checks only. No credential values leave this function.
function productionGatewayChecks({ razorpayKeyId, razorpayKeySecret, razorpayWebhookSecret, razorpayApiBaseUrl,
  perHotelPaymentGatewayEnabled, perHotelPaymentGatewayRequireExplicitPolicy }) {
  const webhookPresent = typeof razorpayWebhookSecret === "string" && razorpayWebhookSecret.trim() !== "";
  const key = String(razorpayKeyId || "");
  return {
    // A TEST platform credential may be retained for past orders. It cannot
    // participate in new commercial checkouts, which require an owner account.
    key: /^rzp_live_[A-Za-z0-9]+$/.test(key) ||
      (perHotelPaymentGatewayEnabled===true && perHotelPaymentGatewayRequireExplicitPolicy===true &&
        /^rzp_test_[A-Za-z0-9]+$/.test(key)) ? "" :
      (key.startsWith("rzp_test_") ? "test_payment_key_in_production" : "invalid_production_payment_key"),
    webhook: !webhookPresent ? "missing_payment_webhook_secret" :
      (razorpayWebhookSecret === razorpayKeySecret || razorpayWebhookSecret === key ? "payment_webhook_secret_reused" : ""),
    endpoint: String(razorpayApiBaseUrl).replace(/\/$/, "") === "https://api.razorpay.com/v1" ?
      "" : "unexpected_production_payment_endpoint"
  };
}

module.exports = { productionGatewayChecks };
