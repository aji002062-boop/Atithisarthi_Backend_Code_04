"use strict";

// bcryptjs is CPU-bound even when called via its asynchronous API. Keep the
// HTTP and event-stream loop responsive without reducing the bcrypt cost.
// Only PINs and digests for the current comparison cross the thread boundary.
const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");
const { availableParallelism } = require("node:os");
// Use the native implementation for standard hashes. The existing JS
// verifier handles legacy variants and systems without a native binary.
function verifier() {
  let native;
  try { native = require("bcrypt"); } catch { /* portable fallback */ }
  return (pin, digest) => {
    if (native && /^\$2[ab]\$/.test(digest)) return native.compareSync(pin, digest);
    return require("bcryptjs").compareSync(pin, digest);
  };
}

if (!isMainThread && workerData === "staff-pin-comparison") {
  const verify = verifier();
  parentPort.on("message", ({ pin, digest }) => {
    try { parentPort.postMessage(verify(pin, digest)); }
    catch { parentPort.postMessage(false); }
  });
}

const width = Math.min(4, Math.max(1, availableParallelism()));
const slots = new Set();
const waiting = [];

function dispatch(prewarm = false) {
  while (waiting.length || (prewarm && slots.size < width)) {
    let slot = waiting.length && Array.from(slots).find(item => !item.task);
    if (!slot) {
      if (slots.size >= width) return;
      let worker;
      try {
        worker = new Worker(__filename, {workerData:"staff-pin-comparison", env:{}});
      } catch {
        // Do not retain queued credentials if a new thread cannot start.
        for (const task of waiting.splice(0)) task.reject(new Error("Staff verification unavailable"));
        return;
      }
      slot = { worker, task:null };
      slots.add(slot);
      worker.on("message", matched => {
        const task = slot.task;
        if (!task) return;
        slot.task = null;
        worker.unref();
        task.resolve(matched === true);
        dispatch();
      });
      worker.on("error", () => { /* exit handles the affected request */ });
      worker.once("exit", () => {
        slots.delete(slot);
        slot.task?.reject(new Error("Staff verification unavailable"));
        slot.task = null;
        dispatch();
      });
    }
    if (!waiting.length) {
      slot.worker.unref();
      continue;
    }
    slot.task = waiting.shift();
    slot.worker.ref();
    slot.worker.postMessage({ pin:slot.task.pin, digest:slot.task.digest });
  }
}

function compare(pin,digest) {
  return new Promise((resolve,reject) => {
    waiting.push({pin, digest, resolve, reject});
    dispatch();
  });
}

let signIns = 0;
async function matchStaffPin(rows, pin) {
  signIns++;
  try {
    // Include pending lookups so the first staff member in a login burst
    // does not immediately occupy every worker with speculative comparisons.
    const candidates = await rows;
    return await compareCandidates(Array.isArray(candidates) ? candidates : [], pin);
  } finally {
    signIns--;
  }
}

async function compareCandidates(rows, pin) {
  // Share the existing workers when several people sign in together.
  // Preserve candidate order, bcrypt cost and the original queue bound.
  for (let i=0; i<rows.length;) {
    const share = Math.max(1, Math.floor(width / signIns));
    const batch = rows.slice(i, i+share);
    i += batch.length;
    if (waiting.length + batch.length > 32) {
      throw Object.assign(new Error("Login queue full"), {code:"STAFF_LOGIN_BUSY"});
    }
    const matches = await Promise.all(batch.map(row=>compare(pin, row.pin_hash || "")));
    const index = matches.indexOf(true);
    if (index !== -1) return batch[index];
  }
  return null;
}

// Prepare threads only. No sample credentials and no shared login state.
function prepareStaffVerifiers() {
  if (isMainThread) dispatch(true);
}

module.exports = {matchStaffPin, prepareStaffVerifiers};
