const crypto = require("crypto");
const { env } = require("../config/env");

const SUPPORTED_PAYMENT_GATEWAYS = ["razorpay"];
const { LEGACY_RAZORPAY_MERCHANT_REF } = require("../payments/payment-domain");

function normalizeProvider(value = "") {
  const provider = String(value || "").trim().toLowerCase();
  return SUPPORTED_PAYMENT_GATEWAYS.includes(provider) ? provider : "razorpay";
}

function getPaymentGatewayConfig() {
  const provider = normalizeProvider(env.paymentGatewayProvider);

  return {
    enabled: !!env.paymentGatewayEnabled,
    isProduction: !!env.isProduction,
    provider,
    currency: String(env.paymentGatewayCurrency || "INR").trim().toUpperCase() || "INR",
    routeTransfersEnabled: !!env.paymentRouteTransfersEnabled,
    razorpay: {
      keyId: env.razorpayKeyId || "",
      keySecret: env.razorpayKeySecret || "",
      webhookSecret: env.razorpayWebhookSecret || "",
      apiBaseUrl: String(env.razorpayApiBaseUrl || "https://api.razorpay.com/v1").replace(/\/$/, ""),
      timeoutMs: Number.isFinite(env.paymentGatewayTimeoutMs) && env.paymentGatewayTimeoutMs > 0
        ? env.paymentGatewayTimeoutMs
        : 10000
    }
  };
}

function getCredentialRef(keyId = "") {
  const fingerprint = crypto.createHash("sha256").update(String(keyId || "")).digest("hex").slice(0, 12);
  return `RAZORPAY_KEY_${fingerprint || "UNCONFIGURED"}`;
}

async function fetchWithProviderTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (error?.name === "AbortError") {
      const timeoutError = new Error("Payment provider request outcome is unknown");
      timeoutError.code = "PROVIDER_TIMEOUT";
      timeoutError.uncertain = true;
      throw timeoutError;
    }
    const networkError = new Error("Payment provider connection interrupted");
    networkError.code = "PROVIDER_NETWORK_ERROR";
    networkError.uncertain = true;
    throw networkError;
  } finally {
    clearTimeout(timer);
  }
}

function getPaymentGatewaySafetyIssue(config = getPaymentGatewayConfig()) {
  if (!config.enabled) {
    return "";
  }

  if (
    config.provider === "razorpay" &&
    !config.isProduction &&
    config.razorpay.keyId &&
    !config.razorpay.keyId.startsWith("rzp_test_")
  ) {
    return "Refusing to use a non-test Razorpay key outside production";
  }

  return "";
}

function isPaymentGatewayConfigured() {
  const config = getPaymentGatewayConfig();

  if (!config.enabled) {
    return false;
  }

  if (getPaymentGatewaySafetyIssue(config)) {
    return false;
  }

  if (config.provider === "razorpay") {
    return Boolean(config.razorpay.keyId && config.razorpay.keySecret);
  }

  return false;
}

function assertPaymentGatewayConfigured() {
  const config = getPaymentGatewayConfig();
  const safetyIssue = getPaymentGatewaySafetyIssue(config);

  if (safetyIssue) {
    throw new Error(safetyIssue);
  }

  if (!isPaymentGatewayConfigured()) {
    throw new Error("Payment gateway is not configured");
  }
}

function toGatewayMinorAmount(amount) {
  const numericAmount = Number(amount);

  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    throw new Error("Payment amount must be greater than zero");
  }

  return Math.round(numericAmount * 100);
}

function buildRazorpayAuthHeader(keyId, keySecret) {
  return `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`;
}

function getRazorpayRuntimeOptions(overrides = {}) {
  const config = getPaymentGatewayConfig();
  return {
    keyId: String(overrides.keyId ?? config.razorpay.keyId ?? "").trim(),
    keySecret: String(overrides.keySecret ?? config.razorpay.keySecret ?? ""),
    webhookSecret: String(overrides.webhookSecret ?? config.razorpay.webhookSecret ?? ""),
    apiBaseUrl: String(overrides.apiBaseUrl ?? config.razorpay.apiBaseUrl).replace(/\/$/, ""),
    timeoutMs: Number.isFinite(Number(overrides.timeoutMs)) && Number(overrides.timeoutMs) > 0
      ? Number(overrides.timeoutMs)
      : config.razorpay.timeoutMs,
    currency: String(overrides.currency ?? config.currency ?? "INR").trim().toUpperCase() || "INR"
  };
}

function assertRazorpayRuntimeOptions(options) {
  if (!options.keyId || !options.keySecret) {
    const error = new Error("Payment gateway credential is unavailable");
    error.code = "PAYMENT_GATEWAY_CREDENTIAL_UNAVAILABLE";
    throw error;
  }
}

// Return only fixed vocabulary to the owner. Razorpay descriptions may
// include merchant references or arbitrary parameters, even in TEST.
function testRefundDiagnostic(error) {
  if(!error || typeof error!=="object")return "No structured Razorpay error. Check the merchant dashboard.";
  const tags=[];
  for(const field of ["code","source","step","reason","field","description"]){
    const value=String(error[field]||"").slice(0,500).toLowerCase();
    const safeWords=new Set(("bad request error server gateway merchant bank customer business account invalid input " +
      "refund refunds payment payments amount failed failure code source step reason field order transaction transactions " +
      "mode test live captured authorized settled settlement available balance funds blocked debit credit insufficient " +
      "not less than below greater high low minimum maximum exceed exceeded limit reached only allowed partial full " +
      "permitted restricted forbidden international domestic currency inr paise rupees minimum amount support supported " +
      "disabled activated active access enabled permissions permission feature service unavailable please contact " +
      "speed normal instant receipt idempotency idempotent key send retry request different same duplicate already " +
      "processing processed another exists currently being refunded progress pending timeout time expired after before " +
      "older hours days minutes months number attempts pay details method api action period format characters " +
      "required mandatory valid length unique must cannot be initiated initiate create created unable perform " +
      "something went wrong again later try internal authentication verification kyc completed on for with " +
      "can this is at least of more no has been your you and should have do from to").split(" "));
    const words=value.split(/[^a-z0-9]+/).filter(word=>safeWords.has(word)||/^\d{1,3}$/.test(word));
    if(words.length)tags.push(field+"="+words.join(" ").slice(0,165));
  }
  return tags.length?tags.join(" · "):"Unrecognized Razorpay error. Check the merchant dashboard.";
}

function refundRefusal(error,status,isTest) {
  const detail=String(error?.description||"").slice(0,500);
  const reason=String(error?.reason||"");
  if(status!==400 || error?.code!=="BAD_REQUEST_ERROR" || !detail ||
    /already|duplicate|receipt|idempoten|in.progress|concurrent|processing|busy|timeout|try again|retry|pending|conflict|internal error|went wrong|temporar|later|unknown/i.test(detail+" "+reason))return null;
  if(/insufficient|not enough|balance.*(low|enough|less|sufficient|available)|balance_exceeded/i.test(detail+" "+reason))return "balance";
  if(/(older|old payment|too old|refund period|time limit|expired|[0-9]+\s*(days?|months?|hours?)|refund window)/i.test(detail))return "window";
  if(isTest && /test (mode|payment|transaction)|in test|test_mode/i.test(detail+" "+reason))return "test_restriction";
  if(/(partial|full|method|gateway).*(refund|supported|allowed|not possible)|refund.*(method|partial|not supported)/i.test(detail))return "method";
  if(/(maximum|limit|number of refunds|exceed)/i.test(detail))return "limit";
  if(/minimum|at least|less than/i.test(detail))return "minimum";
  if(/(disabled|not enabled|not activated|not permitted|not allowed|not eligible|restricted|not active|not authorised|not authorized)/i.test(detail))return "account";
  if(isTest && (/invalid|mandatory|not valid|required|cannot be|must be|not possible|not available|not applicable|not permissible|not accept|denied|not configured/i.test(detail) ||
    /^(input_validation_failed|invalid_request_error|invalid_request|invalid_parameter|payment_not_refundable)$/.test(reason)))return "test_restriction";
  return null;
}

function providerRequestError(response, fallbackCode) {
  const error = new Error("Payment provider request failed");
  error.code = fallbackCode;
  error.providerStatus = Number(response?.status) || null;
  return error;
}

function verifyHmac({ secret, content, signature }) {
  const normalizedSecret = String(secret || "");
  const normalizedSignature = String(signature || "").trim();
  if (!normalizedSecret || !content || !/^[a-fA-F0-9]{64}$/.test(normalizedSignature)) return false;
  const expected = crypto.createHmac("sha256", normalizedSecret).update(content).digest();
  const actual = Buffer.from(normalizedSignature, "hex");
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function normalizeRazorpayTransfers(transfers = []) {
  if (!Array.isArray(transfers)) {
    return [];
  }

  return transfers
    .map((transfer) => {
      const account = String(transfer?.account || "").trim();
      const amountMinor = Number(transfer?.amount || 0);
      const currency = String(transfer?.currency || "INR").trim().toUpperCase();
      const notes =
        transfer?.notes &&
        typeof transfer.notes === "object" &&
        !Array.isArray(transfer.notes)
          ? transfer.notes
          : {};
      const linkedAccountNotes = Array.isArray(transfer?.linked_account_notes)
        ? transfer.linked_account_notes
            .map((key) => String(key || "").trim())
            .filter((key) => key && Object.prototype.hasOwnProperty.call(notes, key))
        : [];
      const normalizedTransfer = {
        account,
        amount: Math.round(amountMinor),
        currency,
        notes,
        on_hold: transfer?.on_hold === true
      };

      if (linkedAccountNotes.length) {
        normalizedTransfer.linked_account_notes = linkedAccountNotes;
      }

      if (transfer?.on_hold_until) {
        normalizedTransfer.on_hold_until = transfer.on_hold_until;
      }

      return normalizedTransfer;
    })
    .filter((transfer) => (
      /^acc_[A-Za-z0-9]+$/.test(transfer.account) &&
      Number.isInteger(transfer.amount) &&
      transfer.amount > 0 &&
      transfer.currency === "INR"
    ));
}

async function createRazorpayOrder({ amount, currency, receipt, notes, transfers } = {}) {
  const config = getPaymentGatewayConfig();
  assertPaymentGatewayConfigured();

  const amountMinor = toGatewayMinorAmount(amount);
  const normalizedTransfers = normalizeRazorpayTransfers(transfers);
  const requestBody = {
    amount: amountMinor,
    currency: currency || config.currency,
    receipt,
    notes: notes || {},
    payment_capture: 1
  };

  if (normalizedTransfers.length) {
    requestBody.transfers = normalizedTransfers;
    requestBody.partial_payment = false;
  }

  const response = await fetchWithProviderTimeout(`${config.razorpay.apiBaseUrl}/orders`, {
    method: "POST",
    headers: {
      Authorization: buildRazorpayAuthHeader(
        config.razorpay.keyId,
        config.razorpay.keySecret
      ),
      "Content-Type": "application/json"
    },
    body: JSON.stringify(requestBody)
  }, config.razorpay.timeoutMs);

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const message = data?.error?.description || data?.message || "Failed to create payment order";
    throw new Error(message);
  }

  return {
    provider: "razorpay",
    merchantRef: LEGACY_RAZORPAY_MERCHANT_REF,
    credentialRef: getCredentialRef(config.razorpay.keyId),
    keyId: config.razorpay.keyId,
    gatewayOrderId: data.id,
    gatewayStatus: data.status || "created",
    amount: amountMinor / 100,
    amountMinor,
    currency: data.currency || currency || config.currency,
    receipt: data.receipt || receipt || "",
    transfers: Array.isArray(data.transfers) ? data.transfers : [],
    transfersRequested: normalizedTransfers,
    raw: data
  };
}

async function fetchRazorpayOrderPayments(gatewayOrderId = "") {
  const config = getPaymentGatewayConfig();
  assertPaymentGatewayConfigured();

  const orderId = String(gatewayOrderId || "").trim();

  if (!orderId) {
    throw new Error("Gateway order id is required");
  }

  const response = await fetchWithProviderTimeout(
    `${config.razorpay.apiBaseUrl}/orders/${encodeURIComponent(orderId)}/payments`,
    {
      method: "GET",
      headers: {
        Authorization: buildRazorpayAuthHeader(
          config.razorpay.keyId,
          config.razorpay.keySecret
        )
      }
    },
    config.razorpay.timeoutMs
  );
  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const message = data?.error?.description || data?.message || "Failed to fetch payment status";
    throw new Error(message);
  }

  return {
    provider: "razorpay",
    gatewayOrderId: orderId,
    payments: Array.isArray(data.items) ? data.items : [],
    raw: data
  };
}

async function fetchRazorpayPayment(gatewayPaymentId = "") {
  const config = getPaymentGatewayConfig();
  assertPaymentGatewayConfigured();
  const paymentId = String(gatewayPaymentId || "").trim();
  if (!paymentId) throw new Error("Gateway payment id is required");
  const response = await fetchWithProviderTimeout(
    `${config.razorpay.apiBaseUrl}/payments/${encodeURIComponent(paymentId)}`,
    {
      method: "GET",
      headers: {
        Authorization: buildRazorpayAuthHeader(config.razorpay.keyId, config.razorpay.keySecret)
      }
    },
    config.razorpay.timeoutMs
  );
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = data?.error?.description || data?.message || "Failed to fetch payment status";
    const error = new Error(message);
    error.code = "PROVIDER_LOOKUP_FAILED";
    throw error;
  }
  return {
    provider: "razorpay",
    merchantRef: LEGACY_RAZORPAY_MERCHANT_REF,
    credentialRef: getCredentialRef(config.razorpay.keyId),
    providerOrderId: String(data.order_id || ""),
    providerPaymentId: String(data.id || paymentId),
    amountMinor: Number(data.amount),
    currency: String(data.currency || "").toUpperCase(),
    status: String(data.status || "").toLowerCase(),
    captured: data.captured === true || String(data.status || "").toLowerCase() === "captured",
    raw: data
  };
}

function verifyRazorpaySignature({ gatewayOrderId, gatewayPaymentId, gatewaySignature } = {}) {
  const config = getPaymentGatewayConfig();
  assertPaymentGatewayConfigured();

  const orderId = String(gatewayOrderId || "").trim();
  const paymentId = String(gatewayPaymentId || "").trim();
  const signature = String(gatewaySignature || "").trim();

  if (!orderId || !paymentId || !/^[a-fA-F0-9]{64}$/.test(signature)) {
    return false;
  }

  const expectedSignature = crypto
    .createHmac("sha256", config.razorpay.keySecret)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");

  const expectedBuffer = Buffer.from(expectedSignature, "hex");
  const actualBuffer = Buffer.from(signature, "hex");

  if (expectedBuffer.length !== actualBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(expectedBuffer, actualBuffer);
}

function verifyRazorpayWebhookSignature({ rawBody, gatewaySignature } = {}) {
  const config = getPaymentGatewayConfig();
  const webhookSecret = String(config.razorpay.webhookSecret || "").trim();
  const signature = String(gatewaySignature || "").trim();

  if (!webhookSecret || !rawBody || !/^[a-fA-F0-9]{64}$/.test(signature)) {
    return false;
  }

  const bodyBuffer = Buffer.isBuffer(rawBody)
    ? rawBody
    : Buffer.from(String(rawBody));
  const expectedSignature = crypto
    .createHmac("sha256", webhookSecret)
    .update(bodyBuffer)
    .digest("hex");
  const expectedBuffer = Buffer.from(expectedSignature, "hex");
  const actualBuffer = Buffer.from(signature, "hex");

  if (expectedBuffer.length !== actualBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(expectedBuffer, actualBuffer);
}

async function createPaymentGatewayOrder(payload = {}) {
  const config = getPaymentGatewayConfig();

  if (config.provider === "razorpay") {
    return createRazorpayOrder(payload);
  }

  throw new Error("Unsupported payment gateway provider");
}

async function fetchPaymentGatewayOrderPayments(gatewayOrderId = "") {
  const config = getPaymentGatewayConfig();

  if (config.provider === "razorpay") {
    return fetchRazorpayOrderPayments(gatewayOrderId);
  }

  throw new Error("Unsupported payment gateway provider");
}

function verifyPaymentGatewaySignature(payload = {}) {
  const config = getPaymentGatewayConfig();

  if (config.provider === "razorpay") {
    return verifyRazorpaySignature(payload);
  }

  return false;
}

function getPaymentGatewayAdapter() {
  const config = getPaymentGatewayConfig();
  if (config.provider !== "razorpay") throw new Error("Unsupported payment gateway provider");
  return createRazorpayCredentialAdapter({
    merchantRef: LEGACY_RAZORPAY_MERCHANT_REF,
    credentialRef: getCredentialRef(config.razorpay.keyId),
    keyId: config.razorpay.keyId,
    keySecret: config.razorpay.keySecret,
    webhookSecret: config.razorpay.webhookSecret,
    apiBaseUrl: config.razorpay.apiBaseUrl,
    timeoutMs: config.razorpay.timeoutMs,
    currency: config.currency
  });
}

function createRazorpayCredentialAdapter({
  merchantRef,
  credentialRef,
  keyId,
  keySecret,
  webhookSecret = "",
  apiBaseUrl,
  timeoutMs,
  currency
} = {}) {
  const identity = {
    merchantRef: String(merchantRef || "").trim(),
    credentialRef: String(credentialRef || "").trim()
  };
  const options = getRazorpayRuntimeOptions({
    keyId, keySecret, webhookSecret, apiBaseUrl, timeoutMs, currency
  });
  if (!identity.merchantRef || !identity.credentialRef) {
    const error = new Error("Payment gateway identity is unavailable");
    error.code = "PAYMENT_GATEWAY_IDENTITY_UNAVAILABLE";
    throw error;
  }

  async function providerRequest(path, requestOptions = {}) {
    assertRazorpayRuntimeOptions(options);
    const response = await fetchWithProviderTimeout(`${options.apiBaseUrl}${path}`, {
      ...requestOptions,
      redirect: "error",
      headers: {
        Authorization: buildRazorpayAuthHeader(options.keyId, options.keySecret),
        ...(requestOptions.headers || {})
      }
    }, options.timeoutMs);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const creating = path === "/orders" && requestOptions.method === "POST";
      const error = providerRequestError(response, creating ? "PROVIDER_ORDER_REJECTED" : "PROVIDER_LOOKUP_FAILED");
      if (requestOptions.method==="POST" && path.endsWith("/refund")) {
        // Do not surface arbitrary provider text, account details or credentials.
        const isTest=options.keyId.startsWith("rzp_test_");
        error.refusalCode=refundRefusal(data?.error,response.status,isTest);
        error.refundNotice="Review this request in the merchant dashboard.";
        if(isTest && response.status===400)error.refundNotice=testRefundDiagnostic(data?.error);
      }
      if (creating && ![400, 401, 403, 422, 429].includes(response.status)) {
        error.code = "PROVIDER_OUTCOME_UNKNOWN";
        error.uncertain = true;
      }
      throw error;
    }
    if (path === "/orders" && (typeof data?.id !== "string" || !data.id.trim())) {
      const error = new Error("Provider returned no order reference");
      error.code = "PROVIDER_OUTCOME_UNKNOWN";
      error.uncertain = true;
      throw error;
    }
    return data;
  }

  async function createPaymentOrder({ amountMinor, amount, receipt, notes, transfers } = {}) {
    const normalizedAmount = Number.isSafeInteger(Number(amountMinor))
      ? Number(amountMinor)
      : toGatewayMinorAmount(amount);
    const normalizedTransfers = normalizeRazorpayTransfers(transfers);
    const requestBody = {
      amount: normalizedAmount,
      currency: options.currency,
      receipt,
      notes: notes || {},
      payment_capture: 1
    };
    if (normalizedTransfers.length) {
      requestBody.transfers = normalizedTransfers;
      requestBody.partial_payment = false;
    }
    const data = await providerRequest("/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(requestBody)
    });
    return {
      provider: "razorpay",
      merchantRef: identity.merchantRef,
      credentialRef: identity.credentialRef,
      keyId: options.keyId,
      gatewayOrderId: data.id,
      gatewayStatus: data.status || "created",
      amount: normalizedAmount / 100,
      amountMinor: normalizedAmount,
      currency: String(data.currency || options.currency).toUpperCase(),
      receipt: data.receipt || receipt || "",
      transfers: Array.isArray(data.transfers) ? data.transfers : [],
      transfersRequested: normalizedTransfers,
      raw: data
    };
  }

  async function getPaymentStatus(paymentId = "") {
    const normalizedId = String(paymentId || "").trim();
    if (!normalizedId) {
      const error = new Error("Provider payment id is required");
      error.code = "PROVIDER_PAYMENT_MISSING";
      throw error;
    }
    const data = await providerRequest(`/payments/${encodeURIComponent(normalizedId)}`, { method: "GET" });
    return {
      provider: "razorpay",
      merchantRef: identity.merchantRef,
      credentialRef: identity.credentialRef,
      providerOrderId: String(data.order_id || ""),
      providerPaymentId: String(data.id || normalizedId),
      amountMinor: Number(data.amount),
      currency: String(data.currency || "").toUpperCase(),
      status: String(data.status || "").toLowerCase(),
      captured: data.captured === true || String(data.status || "").toLowerCase() === "captured",
      raw: data
    };
  }

  async function listRefunds(paymentId) {
    const result = await providerRequest(`/payments/${encodeURIComponent(paymentId)}/refunds?count=100`, {
      method: "GET", redirect: "error"
    });
    if (!Array.isArray(result.items) || result.items.length >= 100) throw new Error("Refund review required");
    return result.items;
  }

  async function settlementPage(day,skip) {
    if(!/^\d{4}-\d\d-\d\d$/.test(day)||!Number.isInteger(skip)||skip<0||skip>400)throw Error("Invalid settlement range");
    const [year,month,date]=day.split("-");
    const result=await providerRequest("/settlements/recon/combined?year="+year+"&month="+month+"&day="+date+"&count=100&skip="+skip,
      {method:"GET",redirect:"error"});
    if(!Array.isArray(result.items)||result.items.length>100)throw Error("Incomplete reconciliation");
    return result.items;
  }
  async function settlementById(id) {
    if(!/^setl_[A-Za-z0-9]+$/.test(id))throw Error("Invalid settlement");
    return providerRequest("/settlements/"+id,{method:"GET",redirect:"error"});
  }
  async function createTestRefund(paymentId, amountMinor, receipt) {
    if (!options.keyId.startsWith("rzp_test_")) throw new Error("TEST refund refused");
    return submitRefund(paymentId,amountMinor,receipt);
  }
  async function createLiveRefund(paymentId,amountMinor,receipt,grant) {
    if (!options.keyId.startsWith("rzp_live_") || !getPaymentGatewayConfig().isProduction ||
      options.apiBaseUrl!=="https://api.razorpay.com/v1" ||
      !require("../payments/owner-review").consumeLiveDispatch(grant,createLiveRefund,paymentId,amountMinor,receipt))
      throw Error("LIVE refund refused");
    return submitRefund(paymentId,amountMinor,receipt);
  }
  async function submitRefund(paymentId,amountMinor,receipt) {
    if (!/^pay_[A-Za-z0-9]+$/.test(paymentId) ||
        !Number.isSafeInteger(amountMinor) || amountMinor < 100 || !/^[0-9a-f-]{36}$/i.test(receipt)) {
      throw new Error("Invalid refund request");
    }
    return providerRequest(`/payments/${encodeURIComponent(paymentId)}/refund`, {
      method: "POST", redirect: "error",
      headers: { "Content-Type": "application/json", "X-Refund-Idempotency": receipt },
      body: JSON.stringify({ amount: amountMinor, speed: "normal", receipt })
    });
  }

  // An empty list of attempts does not establish that this credential can
  // access the original merchant order. Require a specific provider object.
  async function verifyAccountOrder(intent) {
    const id = intent.provider_order_id;
    const amount = Number(intent.expected_amount_minor);
    const mismatch = new Error("Merchant evidence mismatch");
    if (!/^order_[A-Za-z0-9]+$/.test(id) || !Number.isSafeInteger(amount) ||
        amount <= 0 || intent.currency !== "INR") throw mismatch;
    const order = await providerRequest("/orders/" + id, { method: "GET", redirect: "error" });
    if (order.entity !== "order" || order.id !== id || order.amount !== amount ||
        order.currency !== intent.currency) throw mismatch;
    if (intent.status === "PAID") {
      const pid = intent.provider_payment_id;
      if (!/^pay_[A-Za-z0-9]+$/.test(pid) || order.status !== "paid") throw mismatch;
      const payment = await providerRequest("/payments/" + pid, { method: "GET", redirect: "error" });
      if (payment.entity !== "payment" || payment.id !== pid || payment.order_id !== id ||
          payment.amount !== amount || payment.currency !== intent.currency ||
          !["captured", "refunded"].includes(payment.status)) throw mismatch;
    }
    return {status:order.status,attempts:order.attempts,amountPaid:order.amount_paid};
  }

  async function verifyUnattemptedTestOrder(intent) {
    const deny=()=>{throw new Error("Unattempted TEST order not verified");};
    if(!options.keyId.startsWith("rzp_test_") || intent.status!=="PENDING" ||
      identity.credentialRef!==intent.credential_ref || identity.merchantRef!==intent.merchant_ref)deny();
    const order=await verifyAccountOrder(intent);
    if(order.status!=="created" || order.amountPaid!==0 || order.attempts!==0)deny();
    const list=await providerRequest("/orders/"+intent.provider_order_id+"/payments",{method:"GET",redirect:"error"});
    if(list?.entity!=="collection" || list.count!==0 || !Array.isArray(list.items) || list.items.length!==0)deny();
    return {...order,paymentCount:0};
  }

  async function getOrderPayments(orderId = "") {
    const normalizedId = String(orderId || "").trim();
    if (!normalizedId) {
      const error = new Error("Provider order id is required");
      error.code = "PROVIDER_ORDER_MISSING";
      throw error;
    }
    const data = await providerRequest(`/orders/${encodeURIComponent(normalizedId)}/payments`, { method: "GET" });
    return Array.isArray(data.items) ? data.items : [];
  }

  function verifyCheckoutEvidence({ gatewayOrderId, gatewayPaymentId, gatewaySignature } = {}) {
    const orderId = String(gatewayOrderId || "").trim();
    const paymentId = String(gatewayPaymentId || "").trim();
    if (!orderId || !paymentId) return false;
    return verifyHmac({
      secret: options.keySecret,
      content: `${orderId}|${paymentId}`,
      signature: gatewaySignature
    });
  }

  function verifyWebhook({ rawBody, gatewaySignature } = {}) {
    const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ""));
    return verifyHmac({ secret: options.webhookSecret, content: body, signature: gatewaySignature });
  }

  async function testConnection() {
    await providerRequest("/orders?count=1", { method: "GET" });
    return { ok: true, provider: "razorpay" };
  }

  return Object.freeze({
    provider: "razorpay",
    merchantRef: identity.merchantRef,
    credentialRef: identity.credentialRef,
    publicKeyId: options.keyId,
    createPaymentOrder,
    getPaymentStatus,
    getOrderPayments,
    verifyAccountOrder,
    verifyUnattemptedTestOrder,
    listRefunds,
    createTestRefund,
    createLiveRefund,
    settlementPage,
    settlementById,
    verifyCheckoutEvidence,
    verifyWebhook,
    testConnection
  });
}

module.exports = {
  getPaymentGatewayConfig,
  getPaymentGatewaySafetyIssue,
  isPaymentGatewayConfigured,
  createPaymentGatewayOrder,
  fetchRazorpayPayment,
  fetchPaymentGatewayOrderPayments,
  createRazorpayCredentialAdapter,
  getPaymentGatewayAdapter,
  verifyPaymentGatewaySignature,
  verifyRazorpayWebhookSignature,
  toGatewayMinorAmount
};
