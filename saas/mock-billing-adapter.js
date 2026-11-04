"use strict";

// Local TEST evidence adapter, deliberately separate from hotel gateway clients.
// This does not implement or claim Razorpay recurring subscriptions/webhooks.
const crypto = require("node:crypto");
const { operations } = require("./protocol");
function createMockBillingAdapter(secret) {
  if (typeof secret !== "string" || secret.length < 32) throw new Error("TASK8_MOCK_SIGNING_UNAVAILABLE");
  function canonical(event) {
    const value = operations["payments.record"].parse(event);
    return JSON.stringify(["servehotels-saas-mock-test-v1", value.tenantId, value.invoiceId, value.provider, value.mode,
      value.paymentId, value.eventId, value.amountMinor, value.currency, value.status]);
  }
  function sign(event) { return crypto.createHmac("sha256", secret).update(canonical(event)).digest("hex"); }
  return Object.freeze({
    provider: "mock", mode: "test", providerVerified: false,
    signForLocalTest: sign,
    verifyEvidence(event, signature) {
      if (typeof signature !== "string" || !/^[a-f0-9]{64}$/.test(signature) ||
        !crypto.timingSafeEqual(Buffer.from(sign(event), "hex"), Buffer.from(signature, "hex"))) throw new Error("TASK8_MOCK_SIGNATURE_INVALID");
      return operations["payments.record"].parse(event);
    }
  });
}
module.exports = { createMockBillingAdapter };
