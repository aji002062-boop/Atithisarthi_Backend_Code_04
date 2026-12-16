"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const {once} = require("node:events");
const {createStaffLoginLimiter} = require("../middleware/staff-login-limit");

test("a shared network keeps its failed attempts but successful role sign-ins do not consume the budget", async t => {
  const app = express();
  let status = 200, admitted = 0;
  // Exercise the real limiter in isolation. There is no credential processing.
  app.post("/login", createStaffLoginLimiter(), (_req,res) => {
    admitted++;
    res.status(status).end();
  });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server,"listening");
  async function submit(result, expected = result) {
    status = result;
    const response = await fetch("http://127.0.0.1:" + server.address().port + "/login", {method:"POST"});
    assert.equal(response.status, expected);
    return response;
  }
  for (let i=0; i<4; i++) await submit(401);
  for (let i=0; i<12; i++) await submit(200);
  for (let i=0; i<6; i++) await submit(401);
  const blocked = await submit(200,429);
  const body = await blocked.json();
  assert.equal(admitted,22);
  assert.equal(body.code,"STAFF_LOGIN_RATE_LIMITED");
  assert.equal(body.retryAfterSeconds,Number(blocked.headers.get("Retry-After")));
  assert(body.retryAfterSeconds > 0 && body.retryAfterSeconds <= 900);
  assert.equal(blocked.headers.get("access-control-expose-headers"),"Retry-After");
  assert.equal(blocked.headers.get("cache-control"),"no-store");
});
