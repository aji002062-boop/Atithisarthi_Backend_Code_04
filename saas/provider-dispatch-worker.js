"use strict";

// Trusted finite-pass executor only. No queue lookup, timer, listener, pool,
// environment, transport or application is loaded on import or construction.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STATES = {intent:new Set(["ready","dispatching","bound","unknown","rejected"]),inbox:new Set(["pending","processing","reconciled","quarantine","ignored"])};
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const fault = code => Object.assign(new Error(code), { code });
function requireValue(value, code) { if (!value) throw fault(code); }
function snapshotInput(input) {
  try {
    requireValue(object(input), "TASK8_PROVIDER_DISPATCH_WORKER_INPUT_INVALID");
    const keys = Object.keys(input).sort().join(",");
    requireValue(keys === "budgetMs,jobIds" || keys === "budgetMs,jobIds,signal", "TASK8_PROVIDER_DISPATCH_WORKER_INPUT_INVALID");
    const { jobIds, budgetMs, signal } = input;
    requireValue(Array.isArray(jobIds), "TASK8_PROVIDER_DISPATCH_WORKER_INPUT_INVALID");
    const requestedCount = jobIds.length;
    requireValue(Number.isSafeInteger(requestedCount) && requestedCount >= 0 && requestedCount <= 10 && Number.isSafeInteger(budgetMs)
      && budgetMs >= 1 && budgetMs <= 60000, "TASK8_PROVIDER_DISPATCH_WORKER_INPUT_INVALID");
    const jobs = [];
    for (let i = 0; i < requestedCount; i++) {
      const id = jobIds[i];
      requireValue(typeof id === "string" && UUID.test(id), "TASK8_PROVIDER_DISPATCH_WORKER_INPUT_INVALID");
      const normalized = id.toLowerCase();
      if (!jobs.includes(normalized)) jobs.push(normalized);
    }
    let aborted = () => false;
    if (signal !== undefined) {
      // The native getter checks the AbortSignal brand and bypasses a caller's
      // replacement `aborted` property. No abort reason/listener is consulted.
      const getter = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted").get;
      requireValue(typeof getter.call(signal) === "boolean", "TASK8_PROVIDER_DISPATCH_WORKER_INPUT_INVALID");
      aborted = () => getter.call(signal);
    }
    return { jobs: Object.freeze(jobs), requestedCount, budgetMs, aborted };
  } catch { throw fault("TASK8_PROVIDER_DISPATCH_WORKER_INPUT_INVALID"); }
}
function snapshotResult(record, jobId, kind) {
  if (!object(record)) return null;
  try {
    const { state, mode, productionBillingEnabled, publicActivationApproved } = record;
    const actualId=record[kind==="intent"?"intentId":"eventId"];
    if (actualId !== jobId || !STATES[kind].has(state) || mode !== "test"
      || productionBillingEnabled !== undefined&&productionBillingEnabled !== false
      || publicActivationApproved !== undefined&&publicActivationApproved !== false) return null;
    return Object.freeze({ jobId, state, acknowledged: true });
  } catch { return null; }
}
function createProviderDispatchWorker({ enabled = false, kind, dispatchIntent, reconcileEvent, clock = () => performance.now() } = {}) {
  const observe=kind==="intent"?dispatchIntent:kind==="inbox"?reconcileEvent:null;
  if (enabled === true) requireValue(["intent","inbox"].includes(kind)&&typeof observe === "function" && typeof clock === "function", "TASK8_PROVIDER_DISPATCH_WORKER_CONFIGURATION_INVALID");
  let running = false;
  async function run(input) {
    requireValue(enabled === true, "TASK8_PROVIDER_DISPATCH_WORKER_DISABLED");
    requireValue(!running, "TASK8_PROVIDER_DISPATCH_WORKER_BUSY");
    running = true;
    try {
      const batch = snapshotInput(input), results = [];
      let start, last, elapsedMs = 0;
      const readClock = () => {
        try {
          const now = clock();
          if (typeof now !== "number" || !Number.isFinite(now) || now < 0 || now > Number.MAX_SAFE_INTEGER
            || last !== undefined && now < last) return false;
          last = now;
          if (start === undefined) start = now;
          elapsedMs = Math.floor(now - start); return true;
        } catch { return false; }
      };
      requireValue(readClock(), "TASK8_PROVIDER_DISPATCH_WORKER_CLOCK_INVALID");
      const finish = (outcome, code) => Object.freeze({ kind, mode: "test", outcome, code,
        requestedCount: batch.requestedCount, uniqueCount: batch.jobs.length, attemptedCount: results.length,
        acknowledgedCount: results.filter(result => result.acknowledged).length,
        unstartedCount: batch.jobs.length - results.length, unstartedJobIds: Object.freeze(batch.jobs.slice(results.length)),
        elapsedMs, results: Object.freeze([...results]), productionBillingEnabled: false, publicActivationApproved: false });
      for (const jobId of batch.jobs) {
        if (batch.aborted()) return finish("cancelled", "TASK8_PROVIDER_DISPATCH_WORKER_CANCELLED");
        if (!readClock()) return finish("stopped", "TASK8_PROVIDER_DISPATCH_WORKER_CLOCK_INVALID");
        if (elapsedMs >= batch.budgetMs) return finish("budget_exhausted", "TASK8_PROVIDER_DISPATCH_WORKER_BUDGET_EXHAUSTED");
        let observed;
        try { observed = snapshotResult(await observe(jobId), jobId, kind); }
        catch { /* No raw exception, code getter, reason or provider payload is public authority. */ }
        if (!observed) {
          results.push(Object.freeze({ jobId, acknowledged: false, code: "TASK8_PROVIDER_DISPATCH_WORKER_OUTCOME_UNCONFIRMED" }));
          readClock();
          return finish("stopped", "TASK8_PROVIDER_DISPATCH_WORKER_OUTCOME_UNCONFIRMED");
        }
        results.push(observed);
        if (!readClock()) return finish("stopped", "TASK8_PROVIDER_DISPATCH_WORKER_CLOCK_INVALID");
      }
      return finish("complete", "TASK8_PROVIDER_DISPATCH_WORKER_COMPLETE");
    } finally { running = false; }
  }
  return Object.freeze({ kind, run });
}

module.exports = { createProviderDispatchWorker };
