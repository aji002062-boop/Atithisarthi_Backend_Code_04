"use strict";

// Bootstrap records use the same finite claim-before-I/O lifecycle as provider
// intents. These adapters expose only an internal work acknowledgement; they do
// not turn a plan receipt into a subscription, invoice or entitlement receipt.
function createProviderBootstrapScheduler({ enabled = false, workflow, ...options } = {}) {
  const fail = code => { throw Object.assign(new Error(code), { code }); };
  if (enabled !== true) return Object.freeze({ start() { fail("TASK8_PROVIDER_BOOTSTRAP_SCHEDULER_DISABLED"); }, runOnce() { fail("TASK8_PROVIDER_BOOTSTRAP_SCHEDULER_DISABLED"); },
    async stop() { return this.status(); }, status() { return Object.freeze({ enabled: false, running: false, inFlight: false, scheduled: false, kind: "bootstrap", last: null, mode: "test", productionBillingEnabled: false }); } });
  if (!workflow || typeof workflow.discover !== "function" || typeof workflow.execute !== "function") fail("TASK8_PROVIDER_BOOTSTRAP_SCHEDULER_CONFIGURATION_INVALID");
  const { createProviderDispatchWorker } = require("./provider-dispatch-worker");
  const { createProviderDispatchScheduler } = require("./provider-dispatch-scheduler");
  const states = Object.freeze({ ready: "ready", working: "dispatching", bound: "bound", resolved: "bound", unknown: "unknown", rejected: "rejected" });
  const execute = async id => {
    const record = await workflow.execute(id);
    if (record?.requestId !== id || !Object.hasOwn(states, record.state) || record.mode !== "test" || record.fundsMoved !== false || record.entitlementsChanged !== false
      || record.bindingEnabled !== false || record.productionActivation !== false) fail("TASK8_PROVIDER_BOOTSTRAP_SCHEDULER_RESULT_INVALID");
    return Object.freeze({ intentId: id, state: states[record.state], mode: "test", entitlementChanged: false });
  };
  const worker = createProviderDispatchWorker({ enabled: true, kind: "intent", dispatchIntent: execute, ...(options.clock ? { clock: options.clock } : {}) });
  const scheduler = createProviderDispatchScheduler({ ...options, enabled: true, kind: "intent", worker,
    discover: async (kind, limit) => {
      if (kind !== "intent") fail("TASK8_PROVIDER_BOOTSTRAP_SCHEDULER_CONFIGURATION_INVALID");
      return Object.freeze({ kind: "intent", jobIds: await workflow.discover(limit), mode: "test", productionBillingEnabled: false });
    } });
  const status = () => Object.freeze({ ...scheduler.status(), kind: "bootstrap" });
  return Object.freeze({ start() { scheduler.start(); return status(); }, async stop() { await scheduler.stop(); return status(); },
    async runOnce() { const receipt = await scheduler.runOnce(); return Object.freeze({ ...receipt, kind: "bootstrap" }); }, status });
}
module.exports = { createProviderBootstrapScheduler };
