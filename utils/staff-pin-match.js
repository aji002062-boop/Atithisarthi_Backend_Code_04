"use strict";

// bcryptjs is CPU-bound even when called via its asynchronous API. Keep the
// HTTP and event-stream loop responsive without reducing the bcrypt cost.
// Only PINs and digests for the current comparison cross the thread boundary.
const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");
const { availableParallelism } = require("node:os");
const bcrypt = require("bcryptjs");

if (!isMainThread && workerData === "staff-pin-comparison") {
  parentPort.on("message", ({ pin, digest }) => {
    try { parentPort.postMessage(bcrypt.compareSync(pin, digest)); }
    catch { parentPort.postMessage(false); }
  });
}

const width = Math.min(4, Math.max(1, availableParallelism()));
const slots = new Set();
const waiting = [];

function dispatch() {
  while (waiting.length) {
    let slot = Array.from(slots).find(item => !item.task);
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

async function matchStaffPin(rows, pin) {
  for (let i=0; i<rows.length; i+=width) {
    const batch = rows.slice(i, i+width);
    if (waiting.length + batch.length > 32) {
      throw Object.assign(new Error("Login queue full"), {code:"STAFF_LOGIN_BUSY"});
    }
    const matches = await Promise.all(batch.map(row=>compare(pin, row.pin_hash || "")));
    const index = matches.indexOf(true);
    if (index !== -1) return batch[index];
  }
  return null;
}

module.exports = {matchStaffPin};
