"use strict";
const crypto = require("node:crypto");
const fault = () => Object.assign(new Error("TASK8_PROVIDER_MANDATE_PROOF_REJECTED"), { code: "TASK8_PROVIDER_MANDATE_PROOF_REJECTED" });
function createProviderTestCheckoutProof({ keyId, keySecret, accountId, credentialVersion } = {}) {
  if (typeof keyId !== "string" || !/^rzp_test_[A-Za-z0-9]{1,80}$/.test(keyId) || typeof keySecret !== "string" || keySecret.trim().length < 16 || keySecret.length > 512
    || typeof accountId !== "string" || !/^acc_[A-Za-z0-9]{1,80}$/.test(accountId) || typeof credentialVersion !== "string" || !/^[A-Za-z0-9._-]{1,60}$/.test(credentialVersion)) throw fault();
  return Object.freeze({ keyId, accountId, credentialVersion, mode: "test", verify({ paymentId, serverSubscriptionId, signature } = {}) {
    if (typeof paymentId !== "string" || !/^pay_[A-Za-z0-9]{1,80}$/.test(paymentId) || typeof serverSubscriptionId !== "string" || !/^sub_[A-Za-z0-9]{1,80}$/.test(serverSubscriptionId)
      || typeof signature !== "string" || !/^[a-f0-9]{64}$/.test(signature)) throw fault();
    const expected = crypto.createHmac("sha256", keySecret).update(paymentId + "|" + serverSubscriptionId).digest();
    if (!crypto.timingSafeEqual(expected, Buffer.from(signature, "hex"))) throw fault();
    const signatureDigest = crypto.createHash("sha256").update(signature).digest("hex");
    return Object.freeze({ paymentId, subscriptionId: serverSubscriptionId, signatureDigest,
      verificationDigest: crypto.createHash("sha256").update(JSON.stringify([accountId, credentialVersion, paymentId, serverSubscriptionId, signatureDigest])).digest("hex") });
  } });
}
module.exports = { createProviderTestCheckoutProof };
