"use strict";

// A separate, deliberately small HTTP surface for the OFF-only staging check.
// This factory loads no application configuration, database or worker modules.
const express = require("express");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const assets = Object.freeze({
  "/staging": ["staging-signin.html", "text/html; charset=utf-8"],
  "/staging-signin.js": ["staging-signin.js", "text/javascript; charset=utf-8"],
  "/staging-signin.css": ["staging-signin.css", "text/css; charset=utf-8"]
});
const authRoutes = new Set(["POST /login", "POST /refresh", "POST /logout", "GET /me"]);
const disabledConfig = () => Object.freeze({ controlPlaneEnabled: false, entitlementEnforcementEnabled: false,
  productionActivationEnabled: false, providerBillingEnabled: false, notificationDeliveryEnabled: false });

function createStagingApp({ port, authRouter, saasRouter } = {}) {
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535 ||
    typeof authRouter !== "function" || typeof saasRouter !== "function") throw new Error("TASK8_STAGING_APP_CONFIG_INVALID");
  const origin = `http://127.0.0.1:${port}`, host = `127.0.0.1:${port}`;
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", false);
  app.set("case sensitive routing", true);
  app.set("strict routing", true);
  app.use((req, res, next) => {
    res.set({ "Cache-Control": "no-store", "Pragma": "no-cache", "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Cross-Origin-Resource-Policy": "same-origin",
      "Cross-Origin-Opener-Policy": "same-origin", "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
      "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" });
    const mutation = !["GET", "HEAD"].includes(req.method);
    if (req.headers.host !== host || req.headers.origin && req.headers.origin !== origin ||
      mutation && req.headers.origin !== origin ||
      req.headers["sec-fetch-site"] === "cross-site" ||
      Object.keys(req.headers).some(key => key === "forwarded" || key.startsWith("x-forwarded-")) ||
      !req.url.startsWith("/") || req.url.startsWith("//")) {
      return res.status(403).json({ success: false, code: "TASK8_STAGING_ORIGIN_REJECTED" });
    }
    req.requestId = crypto.randomUUID();
    next();
  });
  app.get("/", (_req, res) => res.redirect(303, "/staging"));
  for (const [url, [filename, type]] of Object.entries(assets)) {
    // Exact fixed files, no user path resolution or general static directory.
    const body = fs.readFileSync(path.resolve(__dirname, "../../frontend/saas", filename));
    app.get(url, (_req, res) => res.type(type).send(body));
  }
  app.use("/api/auth", (req, res, next) => {
    if (!authRoutes.has(`${req.method} ${req.url}`)) return res.status(404).json({ success: false, code: "TASK8_STAGING_ROUTE_UNAVAILABLE" });
    if (req.method === "POST" && !req.is("application/json")) return res.status(415).json({ success: false, code: "TASK8_STAGING_JSON_REQUIRED" });
    next();
  }, express.json({ limit: "16kb", strict: true, inflate: false }), authRouter);
  app.use("/api/admin/saas", (req, res, next) => {
    // No onboarding, grants, configuration, billing or owner mutations here.
    if (req.method !== "GET" || req.url !== "/overview") return res.status(404).json({ success: false, code: "TASK8_STAGING_ROUTE_UNAVAILABLE" });
    next();
  }, saasRouter);
  app.use((_req, res) => res.status(404).json({ success: false, code: "TASK8_STAGING_ROUTE_UNAVAILABLE" }));
  app.use((error, _req, res, _next) => {
    const status = error?.type === "entity.too.large" ? 413 : error?.type === "entity.parse.failed" ? 400 :
      ["encoding.unsupported", "charset.unsupported"].includes(error?.type) ? 415 : 500;
    res.status(status).json({ success: false, code: status === 500 ? "TASK8_STAGING_UNAVAILABLE" : "TASK8_STAGING_BODY_REJECTED" });
  });
  return app;
}

module.exports = { createStagingApp, disabledConfig };
