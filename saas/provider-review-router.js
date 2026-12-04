"use strict";
const express = require("express");
const { strictAdminJson } = require("./domain-verification-router");
const fail = () => Object.assign(new Error("TASK8_PROVIDER_REVIEW_INPUT_INVALID"), { code: "TASK8_PROVIDER_REVIEW_INPUT_INVALID" });
const reject = (res, status, code) => res.status(status).json({ success: false, code });
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[0-9a-f]{12}$/i;
const uuid = v => typeof v === "string" && UUID.test(v), object = v => v !== null && typeof v === "object" && !Array.isArray(v);
const valid = ok => { if (!ok) throw Object.assign(new Error("TASK8_PROVIDER_REVIEW_RESULT_INVALID"), { code: "TASK8_PROVIDER_REVIEW_RESULT_INVALID" }); };
function pageResult(r, input) {
  const fields = { intents: ["id", "contractId", "operation", "state", "subscriptionId", "totalCount", "createdAt"],
    holds: ["id", "intentId", "reasonCode", "createdAt"], mappings: ["id", "planVersionId", "name", "totalCount", "totalMinor", "interval"], mandates: ["id", "intentId", "createdAt"] }[input.kind];
  valid(fields && object(r) && r.tenantId === input.tenantId && r.kind === input.kind && Array.isArray(r.items) && r.items.length <= input.limit
    && (r.nextCursor === null || uuid(r.nextCursor)) && r.mode === "test" && r.productionActivationApproved === false);
  const items = r.items.map(item => { valid(object(item) && uuid(item.id) && fields.every(k => Object.hasOwn(item, k))); return Object.fromEntries(fields.map(k => [k, item[k]])); });
  return { tenantId: input.tenantId, kind: input.kind, items, nextCursor: r.nextCursor, mode: "test", productionActivationApproved: false };
}
function mandateResult(r, input) {
  valid(object(r) && r.tenantId === input.tenantId && r.intentId === input.intentId && uuid(r.contractId)
    && typeof r.subscriptionId === "string" && /^sub_[A-Za-z0-9]{1,80}$/.test(r.subscriptionId) && typeof r.keyId === "string" && /^rzp_test_[A-Za-z0-9]{1,80}$/.test(r.keyId)
    && typeof r.planName === "string" && r.planName.length <= 250 && Number.isSafeInteger(r.totalMinor) && r.totalMinor >= 100 && r.totalMinor <= 4294967295
    && Number.isSafeInteger(r.totalCount) && r.totalCount >= 1 && r.totalCount <= 1000 && ["month", "year"].includes(r.interval) && typeof r.checkoutRequired === "boolean"
    && typeof r.expiresAt === "string" && Number.isFinite(Date.parse(r.expiresAt)) && r.mode === "test" && r.entitlementsChanged === false && r.productionActivationApproved === false);
  return Object.fromEntries(["tenantId", "intentId", "contractId", "subscriptionId", "keyId", "planName", "totalMinor", "totalCount", "interval", "checkoutRequired", "expiresAt", "mode", "entitlementsChanged", "productionActivationApproved"].map(k => [k, r[k]]));
}
function receipt(r, input) {
  valid(object(r) && uuid(r.receiptId) && r.tenantId === input.tenantId && r.intentId === input.intentId && typeof r.duplicate === "boolean"
    && r.signatureVerified === true && r.paymentCapturedVerified === false && r.entitlementsChanged === false && r.mode === "test" && r.productionActivationApproved === false);
  return { receiptId: r.receiptId, tenantId: r.tenantId, intentId: r.intentId, duplicate: r.duplicate, signatureVerified: true,
    paymentCapturedVerified: false, entitlementsChanged: false, mode: "test", productionActivationApproved: false };
}
function safeFailure(error) {
  let code; try { code = error?.code; } catch { /* Redact hostile getters. */ }
  if (["TASK8_PROVIDER_REVIEW_INPUT_INVALID", "TASK8_PROVIDER_MANDATE_PROOF_REJECTED", "22023", "22P02", "23514"].includes(code)) return [400, "TASK8_PROVIDER_REVIEW_INPUT_INVALID"];
  if (["TASK8_SESSION_REQUIRED", "TASK8_SESSION_INVALID", "TASK8_PROVIDER_REVIEW_SESSION_REQUIRED"].includes(code)) return [401, "TASK8_PROVIDER_REVIEW_SESSION_REQUIRED"];
  if (["TASK8_REAUTHENTICATION_FAILED", "TASK8_PROVIDER_REVIEW_REAUTHENTICATION_FAILED"].includes(code)) return [401, "TASK8_PROVIDER_REVIEW_REAUTHENTICATION_FAILED"];
  if (["42501", "P0001", "TASK8_PLATFORM_REQUIRED", "TASK8_GRANT_REQUIRED"].includes(code)) return [403, "TASK8_PROVIDER_REVIEW_ACTION_REJECTED"];
  if (["23505", "40001", "40P01", "TASK8_PROVIDER_REVIEW_CONTEXT_STALE"].includes(code)) return [409, "TASK8_PROVIDER_REVIEW_CONFLICT"];
  if (code === "TASK8_PROVIDER_REVIEW_DISABLED") return [503, code];
  return [503, "TASK8_PROVIDER_REVIEW_OUTCOME_UNCONFIRMED"];
}
const middleware = fn => (req, res, next) => { let done = false; const once = error => { if (!done) { done = true; next(error); } }; try { Promise.resolve(fn(req, res, once)).catch(once); } catch (error) { once(error); } };
const guarded = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);
function createProviderReviewAdminRouter({ enabled = false, workflow, requirePlatformSession, allowedOrigins, admitAdmin } = {}) {
  const router = express.Router();
  router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); res.set("X-Content-Type-Options", "nosniff"); if (enabled !== true) return reject(res, 503, "TASK8_PROVIDER_REVIEW_DISABLED"); next(); });
  if (enabled === true) {
    if (!workflow || !["page", "prepareMandate", "acknowledgeMandate"].every(k => typeof workflow[k] === "function") || typeof requirePlatformSession !== "function"
      || typeof admitAdmin !== "function" || !Array.isArray(allowedOrigins) || !allowedOrigins.length || allowedOrigins.length > 5) throw new Error("TASK8_PROVIDER_REVIEW_CONFIGURATION_INVALID");
    const origins = new Set(allowedOrigins);
    if (origins.size !== allowedOrigins.length) throw new Error("TASK8_PROVIDER_REVIEW_CONFIGURATION_INVALID");
    for (const origin of origins) { let url; try { url = new URL(origin); } catch { throw new Error("TASK8_PROVIDER_REVIEW_CONFIGURATION_INVALID"); } if (typeof origin !== "string" || origin.length > 255 || url.protocol !== "https:" || url.origin !== origin || url.username || url.password) throw new Error("TASK8_PROVIDER_REVIEW_CONFIGURATION_INVALID"); }
    router.use(middleware(admitAdmin));
    router.use((req, res, next) => {
      if (typeof req.url !== "string" || req.url.length > 2048) throw fail();
      if (!["GET", "POST"].includes(req.method)) return reject(res, 405, "TASK8_PROVIDER_REVIEW_METHOD_REJECTED");
      if (req.headers.origin !== undefined && !origins.has(req.headers.origin) || req.method === "POST" && req.headers.origin === undefined) return reject(res, 403, "TASK8_PROVIDER_REVIEW_ORIGIN_REJECTED"); next();
    });
    router.use(middleware(requirePlatformSession));
    router.use((req, _res, next) => { if (req.authPrincipal?.principal_type !== "platform_admin" || !uuid(req.authSession?.session_id) || !/^[1-9][0-9]{0,18}$/.test(String(req.authSession?.version)) || BigInt(req.authSession.version) > 9223372036854775807n) throw Object.assign(new Error("TASK8_PROVIDER_REVIEW_SESSION_REQUIRED"), { code: "TASK8_PROVIDER_REVIEW_SESSION_REQUIRED" }); next(); });
    const raw = express.raw({ type: () => true, limit: 8192, inflate: false });
    router.use((req, res, next) => {
      if (req.method === "GET") { if (req.body !== undefined || req.headers["transfer-encoding"] !== undefined || req.headers["content-length"] !== undefined && req.headers["content-length"] !== "0") return next(fail()); return next(); }
      if (req.url.includes("?")) return next(fail());
      const type = req.headers["content-type"];
      if (req.body !== undefined || typeof type !== "string" || type.length > 200 || type.split(";", 1)[0].trim().toLowerCase() !== "application/json"
        || req.headers["content-encoding"] !== undefined && req.headers["content-encoding"] !== "identity") return next(fail());
      raw(req, res, error => { if (error) return next(fail()); try { req.body = strictAdminJson(req.body); next(); } catch { next(fail()); } });
    });
    router.get("/page", guarded(async (req, res) => {
      const query = new URLSearchParams(req.url.includes("?") ? req.url.slice(req.url.indexOf("?") + 1) : "");
      if ([...query.keys()].some(k => !["tenantId", "kind", "afterId", "limit"].includes(k)) || ["tenantId", "kind"].some(k => query.getAll(k).length !== 1)
        || ["afterId", "limit"].some(k => query.getAll(k).length > 1) || query.has("limit") && !/^(?:[1-9]|1[0-9]|2[0-5])$/.test(query.get("limit"))) throw fail();
      const input = { tenantId: query.get("tenantId"), kind: query.get("kind"), afterId: query.get("afterId"), limit: query.has("limit") ? Number(query.get("limit")) : 25 };
      if (!uuid(input.tenantId) || !["intents", "holds", "mappings", "mandates"].includes(input.kind) || input.afterId !== null && !uuid(input.afterId)) throw fail();
      res.json({ success: true, data: pageResult(await workflow.page(req, input), input) });
    }));
    router.post("/mandate", guarded(async (req, res) => res.json({ success: true, data: mandateResult(await workflow.prepareMandate(req, req.body), req.body) })));
    router.post("/mandate-result", guarded(async (req, res) => res.json({ success: true, data: receipt(await workflow.acknowledgeMandate(req, req.body), req.body) })));
  }
  router.use((_req, res) => reject(res, 404, "TASK8_PROVIDER_REVIEW_ROUTE_NOT_FOUND"));
  router.use((error, _req, res, _next) => { const [status, code] = safeFailure(error); return reject(res, status, code); });
  return router;
}
module.exports = { createProviderReviewAdminRouter };
