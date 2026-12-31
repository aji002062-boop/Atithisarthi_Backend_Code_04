"use strict";

// Loaded before config/env in isolated Node test processes. Never read .env
// or use the developer's actual merchant, database or project credentials.
const { randomUUID } = require("node:crypto");
Object.assign(process.env, {
  NODE_ENV: "test",
  SUPABASE_URL: "https://payment-tests.invalid",
  SUPABASE_SERVICE_ROLE_KEY: randomUUID(),
  JWT_SECRET: randomUUID(),
  TENANT_DATABASE_URL: "",
  DATABASE_URL: "",
  RAZORPAY_API_BASE_URL: "https://provider.invalid/v1",
  RAZORPAY_KEY_ID: "",
  RAZORPAY_KEY_SECRET: "",
  RAZORPAY_WEBHOOK_SECRET: ""
});
