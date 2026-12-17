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
// A display opens on the live ticket list. Reserve a short turn for its
// first comparisons. This does not choose a candidate or change any role.
// Never let a burst of display requests starve the normal login queue.
let displayTurns = 0;
function nextComparison(queue) {
  const normal = queue.findIndex(task => !task.display);
  const display = queue.findIndex(task => task.display);
  if (display >= 0 && (normal < 0 || displayTurns < 4)) {
    displayTurns = Math.min(4, displayTurns + 1);
    return queue.splice(display, 1)[0];
  }
  displayTurns = 0;
  return queue.splice(normal, 1)[0];
}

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
    slot.task = nextComparison(waiting);
    slot.worker.ref();
    slot.worker.postMessage({ pin:slot.task.pin, digest:slot.task.digest });
  }
}

function compare(pin,digest,display) {
  return new Promise((resolve,reject) => {
    waiting.push({pin, digest, display, resolve, reject});
    dispatch();
  });
}

let signIns = 0;
let pendingDisplays = 0;
function delay(ms) { return new Promise(resolve=>setTimeout(resolve,ms)); }
async function matchStaffPin(rows, pin, {kitchenDisplay = false} = {}) {
  signIns++;
  const display = kitchenDisplay === true;
  if (display) pendingDisplays++;
  let lookingUp = true;
  try {
    // Include pending lookups so the first staff member in a login burst
    // does not immediately occupy every worker with speculative comparisons.
    const candidates = await rows;
    lookingUp = false;
    if (display) pendingDisplays--;
    // A sign-in already waiting on its lookup cannot enter the worker queue.
    // Leave a bounded window for it before normal work fills all CPU slots.
    if (!display && signIns > 1) {
      const deadline = performance.now() + 115;
      do { await delay(10); } while (pendingDisplays && performance.now() < deadline);
    }
    return await compareCandidates(Array.isArray(candidates) ? candidates : [], pin, display);
  } finally {
    if (display && lookingUp) pendingDisplays--;
    signIns--;
  }
}

async function compareCandidates(rows, pin, kitchenDisplay) {
  // Share the existing workers when several people sign in together.
  // Preserve candidate order, bcrypt cost and the original queue bound.
  for (let i=0; i<rows.length;) {
    const display = kitchenDisplay && i < 4;
    const share = display ? Math.min(width, 4 - i) : Math.max(1, Math.floor(width / signIns));
    const batch = rows.slice(i, i+share);
    i += batch.length;
    if (waiting.length + batch.length > 32) {
      throw Object.assign(new Error("Login queue full"), {code:"STAFF_LOGIN_BUSY"});
    }
    const matches = await Promise.all(batch.map(row=>compare(pin, row.pin_hash || "", display)));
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
