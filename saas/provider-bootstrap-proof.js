"use strict";
const crypto = require("node:crypto");
const { strictAdminJson } = require("./domain-verification-router");
const fault = () => Object.assign(new Error("TASK8_PROVIDER_BOOTSTRAP_ACCOUNT_PROOF_INVALID"), { code: "TASK8_PROVIDER_BOOTSTRAP_ACCOUNT_PROOF_INVALID" });
// The source is a trusted server callback, never an HTTP command body. HMAC
// proves the raw account/event envelope. TEST keys and a dedicated TEST webhook
// secret remain separate operator pins: generic provider events have no mode bit.
function verifyProviderBootstrapAccountProof({ rawBody, signature, eventId, webhookSecret }, { accountId, credentialVersion, now = Date.now() }) {
  try {
    if (!Buffer.isBuffer(rawBody) || rawBody.length < 1 || rawBody.length > 8192 || typeof signature !== "string" || !/^[a-f0-9]{64}$/.test(signature)
      || typeof eventId !== "string" || !/^[A-Za-z0-9_-]{1,120}$/.test(eventId) || typeof webhookSecret !== "string" || webhookSecret.trim().length < 32 || webhookSecret.length > 512
      || typeof accountId !== "string" || !/^acc_[A-Za-z0-9]{1,80}$/.test(accountId) || typeof credentialVersion !== "string" || !/^[A-Za-z0-9._-]{1,60}$/.test(credentialVersion)
      || !Number.isSafeInteger(now)) throw fault();
    if (!crypto.timingSafeEqual(crypto.createHmac("sha256", webhookSecret).update(rawBody).digest(), Buffer.from(signature, "hex"))) throw fault();
    const event = strictAdminJson(rawBody);
    const required = ["entity", "account_id", "event", "created_at", "payload"], allowed = [...required, "contains", "id"];
    if (Object.keys(event).some(k => !allowed.includes(k)) || required.some(k => !Object.hasOwn(event, k)) || event.entity !== "event" || event.account_id !== accountId
      || typeof event.event !== "string" || !/^[a-z][a-z0-9_]{0,50}\.[a-z][a-z0-9_.]{0,70}$/.test(event.event)
      || !Number.isSafeInteger(event.created_at) || event.created_at < Math.floor(now / 1000) - 86400 || event.created_at > Math.floor(now / 1000) + 300
      || !event.payload || typeof event.payload !== "object" || Array.isArray(event.payload)
      || event.id !== undefined && event.id !== eventId
      || event.contains !== undefined && (!Array.isArray(event.contains) || event.contains.length > 16 || event.contains.some(x => typeof x !== "string" || !/^[a-z_]{1,60}$/.test(x)))) throw fault();
    return Object.freeze({ accountId, credentialVersion, eventId, eventType: event.event, createdAt: event.created_at,
      bodyDigest: crypto.createHash("sha256").update(rawBody).digest("hex"), verifiedAt: new Date(now).toISOString() });
  } catch { throw fault(); }
}
module.exports = { verifyProviderBootstrapAccountProof };
