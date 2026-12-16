"use strict";

const rateLimit = require("express-rate-limit");

function createStaffLoginLimiter() {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    // The hotel shares a network. A completed login removes only its own
    // reservation. Failed attempts still accumulate across staff and owners.
    skipSuccessfulRequests: true,
    requestWasSuccessful: (req, res) => req.method === "POST" && res.statusCode === 200,
    handler(_req, res) {
      const retryAfterSeconds = Number(res.getHeader("Retry-After"));
      res.set("Cache-Control", "no-store");
      res.append("Access-Control-Expose-Headers", "Retry-After");
      res.status(429).json({
        success: false,
        code: "STAFF_LOGIN_RATE_LIMITED",
        message: "Too many unsuccessful sign-ins on this network. Please wait before trying again.",
        retryAfterSeconds: Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds > 0 ? retryAfterSeconds : null
      });
    }
  });
}

module.exports = { createStaffLoginLimiter };
