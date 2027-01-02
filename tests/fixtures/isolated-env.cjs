"use strict";
// These tests import the API configuration but use mocks for storage and payments.
const {randomUUID} = require("node:crypto");
process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = "https://servehotels-tests.invalid";
process.env.SUPABASE_SERVICE_ROLE_KEY = randomUUID();
process.env.JWT_SECRET = randomUUID();
