"use strict";

// Standalone TEST transport. Nothing reads application or guest-gateway credentials.
// Durable dispatch, deduplication and entitlement decisions belong to the caller.
const crypto = require("node:crypto");
const API = "https://api.razorpay.com/v1";
const MAX_RESPONSE_BYTES = 262144;
const MAX_WEBHOOK_BYTES = 65536;
const MIN_PLAN_AMOUNT_MINOR = 100;
const MAX_PLAN_AMOUNT_MINOR = 4294967295;
const NAMESPACE = "task8_test";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SUBSCRIPTION_STATUSES = new Set(["created", "authenticated", "active", "pending", "halted", "cancelled", "completed", "expired", "paused", "resumed"]);
const EVENTS = new Set(["subscription.authenticated", "subscription.activated", "subscription.charged", "subscription.completed", "subscription.updated", "subscription.pending", "subscription.halted", "subscription.cancelled", "subscription.paused", "subscription.resumed"]);

function failure(code, ambiguous = false) {
  return Object.assign(new Error(code), { code, ambiguous });
}
function requireValue(condition, code = "TASK8_PROVIDER_INPUT_INVALID") {
  if (!condition) throw failure(code);
}
function object(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
function exactKeys(value, keys) {
  requireValue(object(value) && Object.keys(value).sort().join(",") === [...keys].sort().join(","));
}
function identifier(value, prefix, nullable = false) {
  if (nullable && value == null) return null;
  requireValue(typeof value === "string" && new RegExp(`^${prefix}_[A-Za-z0-9]{1,80}$`).test(value), "TASK8_PROVIDER_RESPONSE_INVALID");
  return value;
}
function inputIdentifier(value, prefix) {
  try { return identifier(value, prefix); } catch { throw failure("TASK8_PROVIDER_INPUT_INVALID"); }
}
function integer(value, minimum = 0, maximum = Number.MAX_SAFE_INTEGER) {
  requireValue(Number.isSafeInteger(value) && value >= minimum && value <= maximum, "TASK8_PROVIDER_RESPONSE_INVALID");
  return value;
}
function timestamp(value) { return value == null ? null : integer(value); }
function currency(value) {
  requireValue(value === "INR", "TASK8_PROVIDER_RESPONSE_INVALID");
  return value;
}
function noteAttempt(notes) {
  if (!object(notes) || notes.saas_namespace !== NAMESPACE || typeof notes.saas_attempt_id !== "string" || !UUID.test(notes.saas_attempt_id)) return null;
  return notes.saas_attempt_id.toLowerCase();
}
function plan(value) {
  requireValue(object(value) && value.entity === "plan" && object(value.item), "TASK8_PROVIDER_RESPONSE_INVALID");
  requireValue(["monthly", "yearly"].includes(value.period) && value.interval === 1, "TASK8_PROVIDER_RESPONSE_INVALID");
  requireValue(typeof value.item.name === "string" && value.item.name.length <= 250, "TASK8_PROVIDER_RESPONSE_INVALID");
  return Object.freeze({ id: identifier(value.id, "plan"), entity: "plan", name: value.item.name,
    amountMinor: integer(value.item.amount, MIN_PLAN_AMOUNT_MINOR, MAX_PLAN_AMOUNT_MINOR), currency: currency(value.item.currency),
    interval: value.period === "monthly" ? "month" : "year", billingInterval: 1 });
}
function subscription(value) {
  requireValue(object(value) && value.entity === "subscription" && SUBSCRIPTION_STATUSES.has(value.status), "TASK8_PROVIDER_RESPONSE_INVALID");
  const totalCount = integer(value.total_count, 1, 1000);
  const paidCount = integer(value.paid_count, 0, totalCount);
  return Object.freeze({ id: identifier(value.id, "sub"), entity: "subscription", planId: identifier(value.plan_id, "plan"),
    status: value.status, totalCount, paidCount, quantity: integer(value.quantity, 1, 10000),
    currentStart: timestamp(value.current_start), currentEnd: timestamp(value.current_end),
    startAt: timestamp(value.start_at), endedAt: timestamp(value.ended_at), attemptId: noteAttempt(value.notes) });
}
function payment(value) {
  requireValue(object(value) && value.entity === "payment" && ["created", "authorized", "captured", "refunded", "failed"].includes(value.status), "TASK8_PROVIDER_RESPONSE_INVALID");
  requireValue(typeof value.captured === "boolean", "TASK8_PROVIDER_RESPONSE_INVALID");
  const amountMinor = integer(value.amount, 0, 2000000000000);
  return Object.freeze({ id: identifier(value.id, "pay"), entity: "payment", invoiceId: identifier(value.invoice_id, "inv", true),
    amountMinor, currency: currency(value.currency), status: value.status, captured: value.captured,
    amountRefunded: integer(value.amount_refunded, 0, amountMinor) });
}
function invoice(value) {
  requireValue(object(value) && value.entity === "invoice" && ["draft", "issued", "partially_paid", "paid", "cancelled", "expired", "deleted"].includes(value.status), "TASK8_PROVIDER_RESPONSE_INVALID");
  const amountMinor = integer(value.amount, 0, 2000000000000);
  return Object.freeze({ id: identifier(value.id, "inv"), entity: "invoice", subscriptionId: identifier(value.subscription_id, "sub", true),
    paymentId: identifier(value.payment_id, "pay", true), status: value.status, amountMinor,
    amountPaidMinor: integer(value.amount_paid, 0, amountMinor), currency: currency(value.currency),
    billingStart: timestamp(value.billing_start), billingEnd: timestamp(value.billing_end) });
}

async function readBody(response) {
  const declared = response.headers?.get?.("content-length");
  if (declared !== null && declared !== undefined) {
    requireValue(/^\d+$/.test(String(declared)) && Number(declared) <= MAX_RESPONSE_BYTES, "TASK8_PROVIDER_RESPONSE_INVALID");
  }
  if (response.body?.getReader) {
    const reader = response.body.getReader();
    const chunks = [];
    let length = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        length += next.value.byteLength;
        if (length > MAX_RESPONSE_BYTES) throw failure("TASK8_PROVIDER_RESPONSE_INVALID");
        chunks.push(Buffer.from(next.value));
      }
    } catch (error) {
      try { await reader.cancel(); } catch { /* preserve sanitized failure */ }
      throw error;
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  // Injectable minimal transports may expose text() rather than a ReadableStream.
  requireValue(typeof response.text === "function", "TASK8_PROVIDER_RESPONSE_INVALID");
  const body = await response.text();
  requireValue(typeof body === "string" && Buffer.byteLength(body) <= MAX_RESPONSE_BYTES, "TASK8_PROVIDER_RESPONSE_INVALID");
  return body;
}

function testRequest({ enabled = false, keyId, keySecret, fetchImpl, timeoutMs = 8000 }) {
  requireValue(enabled === true, "TASK8_PROVIDER_DISABLED");
  requireValue(typeof keyId === "string" && /^rzp_test_[A-Za-z0-9]{6,100}$/.test(keyId)
    && typeof keySecret === "string" && keySecret.trim().length >= 16 && keySecret.length <= 512
    && typeof fetchImpl === "function" && Number.isSafeInteger(timeoutMs) && timeoutMs >= 10 && timeoutMs <= 15000,
  "TASK8_PROVIDER_CONFIG_UNAVAILABLE");
  const authorization = `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`;

  return async function request(method, path, body, normalize) {
    const controller = new AbortController();
    let timer;
    let receivedStatus = null;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(failure("TASK8_PROVIDER_TIMEOUT")); }, timeoutMs);
    });
    try {
      return await Promise.race([deadline, (async () => {
        const response = await fetchImpl(API + path, {
          method, headers: { Authorization: authorization, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
          ...(body ? { body: JSON.stringify(body) } : {}), signal: controller.signal, redirect: "manual", credentials: "omit"
        });
        requireValue(object(response) && Number.isInteger(response.status), "TASK8_PROVIDER_RESPONSE_INVALID");
        receivedStatus = response.status;
        if (response.redirected || (typeof response.url === "string" && response.url && response.url !== API + path)
            || response.status >= 300 && response.status < 400) throw failure("TASK8_PROVIDER_REDIRECT_REJECTED");
        if (response.status < 200 || response.status >= 300) throw failure("TASK8_PROVIDER_REQUEST_REJECTED");
        const text = await readBody(response);
        let parsed;
        try { parsed = JSON.parse(text); } catch { throw failure("TASK8_PROVIDER_RESPONSE_INVALID"); }
        return normalize(parsed);
      })()]);
    } catch {
      // A lost or malformed POST response cannot establish whether creation happened.
      // Preserve the durable caller's uncertain outcome instead of retrying a mutation.
      const definiteRejection = receivedStatus >= 400 && receivedStatus < 500 && receivedStatus !== 408 && receivedStatus !== 429;
      if (method === "POST" && !definiteRejection) throw failure("TASK8_PROVIDER_OUTCOME_UNKNOWN", true);
      throw failure(method === "POST" ? "TASK8_PROVIDER_REQUEST_REJECTED" : "TASK8_PROVIDER_READ_UNAVAILABLE");
    } finally { clearTimeout(timer); controller.abort(); }
  };
}

function planMethods(request, identity) {
  const notes = {saas_namespace: NAMESPACE};
  if (identity !== undefined) {
    exactKeys(identity, ["planCode", "planVersionId"]);
    requireValue(typeof identity.planCode === "string" && /^[a-z0-9][a-z0-9-]{0,99}$/.test(identity.planCode)
      && typeof identity.planVersionId === "string" && UUID.test(identity.planVersionId));
    notes.saas_plan_code = identity.planCode;
    notes.saas_plan_version_id = identity.planVersionId;
  }
  const normalize = value => {
    const result = plan(value);
    if (identity !== undefined) requireValue(object(value.notes)
      && Object.entries(notes).every(([key, expected]) => value.notes[key] === expected), "TASK8_PROVIDER_RESPONSE_INVALID");
    return result;
  };
  return Object.freeze({
    async createPlan(input) {
      exactKeys(input, ["name", "amountMinor", "interval"]);
      requireValue(typeof input.name === "string" && input.name.trim().length >= 2 && input.name.trim().length <= 120
        && Number.isSafeInteger(input.amountMinor) && input.amountMinor >= MIN_PLAN_AMOUNT_MINOR && input.amountMinor <= MAX_PLAN_AMOUNT_MINOR
        && ["month", "year"].includes(input.interval));
      return request("POST", "/plans", { period: input.interval === "month" ? "monthly" : "yearly", interval: 1,
        item: { name: input.name.trim(), amount: input.amountMinor, currency: "INR" }, notes }, value => {
        const result = normalize(value);
        requireValue(result.name === input.name.trim() && result.amountMinor === input.amountMinor && result.interval === input.interval,
          "TASK8_PROVIDER_RESPONSE_INVALID");
        return result;
      });
    },
    async fetchPlan(id) {
      inputIdentifier(id, "plan");
      const result = await request("GET", "/plans/" + id, null, normalize);
      requireValue(result.id === id, "TASK8_PROVIDER_RESPONSE_INVALID");
      return result;
    }
  });
}

// Provider catalog only. This interface has no account-binding, billing or webhook capability.
function createRazorpayTestPlanClient(config = {}) {
  requireValue(object(config.planIdentity), "TASK8_PROVIDER_PLAN_IDENTITY_REQUIRED");
  return planMethods(testRequest(config), config.planIdentity);
}

function createRazorpayTestClient(config = {}) {
  const request = testRequest(config);
  const {accountId, credentialVersion, webhookSecret} = config;
  requireValue(typeof accountId === "string" && /^acc_[A-Za-z0-9]{1,80}$/.test(accountId)
    && typeof credentialVersion === "string" && /^[A-Za-z0-9._-]{1,80}$/.test(credentialVersion)
    && typeof webhookSecret === "string" && webhookSecret.trim().length >= 32 && webhookSecret.length <= 512,
  "TASK8_PROVIDER_CONFIG_UNAVAILABLE");
  const fetchEntity = async (collection, id, prefix, normalize) => {
    inputIdentifier(id, prefix);
    const result = await request("GET", `/${collection}/${id}`, null, normalize);
    requireValue(result.id === id, "TASK8_PROVIDER_RESPONSE_INVALID");
    return result;
  };
  return Object.freeze({
    provider: "razorpay", mode: "test", accountId, credentialVersion,
    ...planMethods(request),
    async createSubscription(input) {
      exactKeys(input, ["planId", "totalCount", "attemptId"]);
      inputIdentifier(input.planId, "plan");
      requireValue(Number.isSafeInteger(input.totalCount) && input.totalCount >= 1 && input.totalCount <= 1000
        && typeof input.attemptId === "string" && UUID.test(input.attemptId));
      return request("POST", "/subscriptions", { plan_id: input.planId, total_count: input.totalCount, quantity: 1,
        customer_notify: false, notes: { saas_namespace: NAMESPACE, saas_attempt_id: input.attemptId.toLowerCase() } }, value => {
        const result = subscription(value);
        requireValue(result.planId === input.planId && result.totalCount === input.totalCount && result.quantity === 1
          && result.attemptId === input.attemptId.toLowerCase(), "TASK8_PROVIDER_RESPONSE_INVALID");
        return result;
      });
    },
    async cancelSubscription(input) {
      exactKeys(input, ["subscriptionId"]);
      inputIdentifier(input.subscriptionId, "sub");
      return request("POST", `/subscriptions/${input.subscriptionId}/cancel`, { cancel_at_cycle_end: true }, value => {
        const result = subscription(value);
        requireValue(result.id === input.subscriptionId, "TASK8_PROVIDER_RESPONSE_INVALID");
        // Cycle-end cancellation can remain active until the acquired period ends.
        return result;
      });
    },
    fetchSubscription: id => fetchEntity("subscriptions", id, "sub", subscription),
    fetchPayment: id => fetchEntity("payments", id, "pay", payment),
    fetchInvoice: id => fetchEntity("invoices", id, "inv", invoice),
    async listSubscriptions({ planId, count = 100, skip = 0 } = {}) {
      inputIdentifier(planId, "plan");
      requireValue(Number.isSafeInteger(count) && count >= 1 && count <= 100 && Number.isSafeInteger(skip) && skip >= 0 && skip <= 100000);
      return request("GET", `/subscriptions?plan_id=${planId}&count=${count}&skip=${skip}`, null, value => {
        requireValue(object(value) && value.entity === "collection" && Array.isArray(value.items) && value.items.length <= count, "TASK8_PROVIDER_RESPONSE_INVALID");
        const items = value.items.map(subscription);
        requireValue(items.every(item => item.planId === planId), "TASK8_PROVIDER_RESPONSE_INVALID");
        return Object.freeze({ items: Object.freeze(items), count: items.length, skip });
      });
    },
    verifyWebhook: input => verifyRazorpayTestWebhook({ ...input, accountId, webhookSecret })
  });
}

function verifyRazorpayTestWebhook({ rawBody, signature, eventId, accountId, webhookSecret } = {}) {
  requireValue(Buffer.isBuffer(rawBody) && rawBody.length > 0 && rawBody.length <= MAX_WEBHOOK_BYTES
    && typeof signature === "string" && /^[a-f0-9]{64}$/.test(signature)
    && typeof eventId === "string" && /^[A-Za-z0-9_-]{1,120}$/.test(eventId)
    && typeof accountId === "string" && /^acc_[A-Za-z0-9]{1,80}$/.test(accountId)
    && typeof webhookSecret === "string" && webhookSecret.trim().length >= 32 && webhookSecret.length <= 512,
  "TASK8_PROVIDER_WEBHOOK_REJECTED");
  const expected = crypto.createHmac("sha256", webhookSecret).update(rawBody).digest();
  requireValue(crypto.timingSafeEqual(expected, Buffer.from(signature, "hex")), "TASK8_PROVIDER_WEBHOOK_REJECTED");
  let event;
  try { event = JSON.parse(rawBody.toString("utf8")); } catch { throw failure("TASK8_PROVIDER_WEBHOOK_REJECTED"); }
  try {
    requireValue(object(event) && event.entity === "event" && event.account_id === accountId && EVENTS.has(event.event), "TASK8_PROVIDER_WEBHOOK_REJECTED");
    const normalizedSubscription = subscription(event.payload?.subscription?.entity);
    const normalizedPayment = event.payload?.payment?.entity == null ? null : payment(event.payload.payment.entity);
    requireValue(event.event !== "subscription.charged" || normalizedPayment !== null, "TASK8_PROVIDER_WEBHOOK_REJECTED");
    return Object.freeze({ eventId, event: event.event, accountId, createdAt: integer(event.created_at),
      bodyDigest: crypto.createHash("sha256").update(rawBody).digest("hex"),
      subscription: normalizedSubscription, payment: normalizedPayment });
  } catch { throw failure("TASK8_PROVIDER_WEBHOOK_REJECTED"); }
}

module.exports = { createRazorpayTestClient, createRazorpayTestPlanClient, verifyRazorpayTestWebhook };
