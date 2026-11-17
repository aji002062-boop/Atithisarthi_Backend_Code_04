"use strict";

// A credential capability read only. This does not identify the merchant account,
// create provider data, or enable the Task 8 control plane.
const URL = "https://api.razorpay.com/v1/plans?count=1&skip=0";
const MAX_RESPONSE_BYTES = 262144;
// Only errors created from this probe's actual response can carry diagnostics.
// Transport exceptions must not inject arbitrary error properties into output.
const HTTP_REJECTIONS = new WeakMap();
const CODES = new Set([
  "TASK8_TEST_API_CONFIG_INVALID", "TASK8_TEST_API_READ_UNAVAILABLE",
  "TASK8_TEST_API_TIMEOUT", "TASK8_TEST_API_REDIRECT_REJECTED",
  "TASK8_TEST_API_REQUEST_REJECTED", "TASK8_TEST_API_RESPONSE_INVALID"
]);

function failure(code) { return Object.assign(new Error(code), { code }); }
function getHttpRejectionDetails(error) {
  return error !== null && typeof error === "object" ? { ...HTTP_REJECTIONS.get(error) } : {};
}
function rejectedResponse(status) {
  const error = failure("TASK8_TEST_API_REQUEST_REJECTED");
  const failureClass = status === 401 ? "AUTHENTICATION_REJECTED"
    : status === 403 ? "ACCESS_DENIED" : status === 429 ? "RATE_LIMITED"
    : status >= 500 ? "PROVIDER_SERVER_ERROR" : "HTTP_REQUEST_REJECTED";
  HTTP_REJECTIONS.set(error, Object.freeze({ httpStatus: status, failureClass }));
  return error;
}
function safeErrorCode(error) {
  try { const code = error?.code; return CODES.has(code) ? code : "TASK8_TEST_API_READ_UNAVAILABLE"; }
  catch { return "TASK8_TEST_API_READ_UNAVAILABLE"; }
}
function requireValue(condition, code) { if (!condition) throw failure(code); }
function object(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
function validCredentials(keyId, keySecret) {
  return typeof keyId === "string" && /^rzp_test_[A-Za-z0-9]{6,100}$/.test(keyId)
    && typeof keySecret === "string" && /^[\x21-\x7e]{16,512}$/.test(keySecret)
    && ![keyId, keySecret].some(value => /REPLACE_WITH|PLACEHOLDER|CHANGE_ME|CHANGEME|^YOUR_/i.test(value));
}
function cancel(reader) {
  // A transport's cancellation must not extend the request deadline.
  try { Promise.resolve(reader.cancel()).catch(() => {}); } catch { /* fixed errors only */ }
}
async function readBody(response) {
  const declared = response.headers?.get?.("content-length");
  if (declared !== null && declared !== undefined) {
    requireValue(/^\d+$/.test(String(declared)) && Number(declared) <= MAX_RESPONSE_BYTES,
      "TASK8_TEST_API_RESPONSE_INVALID");
  }
  if (response.body?.getReader) {
    const reader = response.body.getReader(), chunks = [];
    let size = 0;
    try {
      for (;;) {
        const next = await reader.read();
        requireValue(object(next) && typeof next.done === "boolean", "TASK8_TEST_API_RESPONSE_INVALID");
        if (next.done) break;
        requireValue(next.value instanceof Uint8Array, "TASK8_TEST_API_RESPONSE_INVALID");
        size += next.value.byteLength;
        requireValue(size <= MAX_RESPONSE_BYTES, "TASK8_TEST_API_RESPONSE_INVALID");
        chunks.push(Buffer.from(next.value));
      }
    } catch (error) { cancel(reader); throw error; }
    finally { try { reader.releaseLock?.(); } catch { /* do not expose transport errors */ } }
    return Buffer.concat(chunks, size).toString("utf8");
  }
  // Tests can inject a minimal response without a Web ReadableStream.
  requireValue(typeof response.text === "function", "TASK8_TEST_API_RESPONSE_INVALID");
  const body = await response.text();
  requireValue(typeof body === "string" && Buffer.byteLength(body) <= MAX_RESPONSE_BYTES,
    "TASK8_TEST_API_RESPONSE_INVALID");
  return body;
}

async function probeRazorpayTestPlanAccess(input = {}) {
  let controller, timer;
  try {
    requireValue(object(input), "TASK8_TEST_API_CONFIG_INVALID");
    const { keyId, keySecret, fetchImpl, timeoutMs = 8000 } = input;
    requireValue(validCredentials(keyId, keySecret) && typeof fetchImpl === "function"
      && Number.isSafeInteger(timeoutMs) && timeoutMs >= 10 && timeoutMs <= 15000,
    "TASK8_TEST_API_CONFIG_INVALID");
    controller = new AbortController();
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(failure("TASK8_TEST_API_TIMEOUT")); }, timeoutMs);
    });
    return await Promise.race([deadline, (async () => {
      const response = await fetchImpl(URL, {
        method: "GET", headers: { Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`,
          Accept: "application/json" }, signal: controller.signal,
        redirect: "manual", credentials: "omit", cache: "no-store"
      });
      requireValue(object(response), "TASK8_TEST_API_RESPONSE_INVALID");
      const status = response.status;
      requireValue(Number.isInteger(status) && status >= 200 && status <= 599, "TASK8_TEST_API_RESPONSE_INVALID");
      requireValue(!response.redirected && !(status >= 300 && status < 400)
        && !(typeof response.url === "string" && response.url && response.url !== URL),
      "TASK8_TEST_API_REDIRECT_REJECTED");
      if (status >= 400) throw rejectedResponse(status);
      const text = await readBody(response);
      let body;
      try { body = JSON.parse(text); } catch { throw failure("TASK8_TEST_API_RESPONSE_INVALID"); }
      requireValue(object(body) && body.entity === "collection" && Array.isArray(body.items)
        && body.items.length <= 1 && Number.isSafeInteger(body.count) && body.count === body.items.length
        && body.items.every(item => object(item) && item.entity === "plan"
          && typeof item.id === "string" && /^plan_[A-Za-z0-9]{1,80}$/.test(item.id)),
      "TASK8_TEST_API_RESPONSE_INVALID");
      // Drop the entire body: listing plans cannot verify an account binding.
      return Object.freeze({ check: "TASK8_RAZORPAY_TEST_API_READ_V1", result: "PASS", apiRead: "plans.list",
        testApiCredentialsAccepted: true, accountBindingVerified: false, plansCreated: 0,
        subscriptionsCreated: 0, customerCharged: false, runtimeFlagsChanged: false });
    })()]);
  } catch (error) {
    // Preserve only our numeric HTTP status and fixed class. Never read a rejected
    // response body or attach credentials, transport messages, stack or cause.
    const sanitized = failure(safeErrorCode(error));
    if (HTTP_REJECTIONS.has(error)) HTTP_REJECTIONS.set(sanitized, HTTP_REJECTIONS.get(error));
    throw sanitized;
  } finally { clearTimeout(timer); controller?.abort(); }
}

module.exports = { probeRazorpayTestPlanAccess, validCredentials, getHttpRejectionDetails };
