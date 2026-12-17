"use strict";

// Only server-built read batches enter this queue. Each caller retains
// its own transaction, guard, permission checks and result, in wire order.
// A request arriving after dispatch can never reuse an earlier result.
function createReadBatcher({delay = 4, capacity = 4} = {}) {
  const queues = new WeakMap();
  return function schedule(pool, key, sql, commands) {
    if (!queues.has(pool)) queues.set(pool, new Map());
    const pending = queues.get(pool);
    let group = pending.get(key);
    if (!group) {
      group = {entries:[]};
      pending.set(key, group);
      group.timer = setTimeout(flush, delay);
    }
    return new Promise((resolve, reject) => {
      group.entries.push({sql,commands,resolve,reject});
      if (group.entries.length === capacity) void flush();
    });

    async function flush() {
      if (pending.get(key) !== group) return;
      pending.delete(key);
      clearTimeout(group.timer);
      const entries = group.entries;
      try {
        const results = await pool.query(entries.map(x=>x.sql).join(";\n"));
        const expected = entries.flatMap(x=>x.commands);
        if (!Array.isArray(results) || results.length !== expected.length ||
            expected.some((cmd,i)=>results[i]?.command !== cmd)) {
          throw Object.assign(new Error("Incomplete database batch"), {code:"TENANT_BATCH_INVALID"});
        }
        let offset = 0;
        for (const item of entries) {
          item.resolve(results.slice(offset,offset+item.commands.length));
          offset += item.commands.length;
        }
      } catch (error) {
        // No partial delivery and no automatic replay of a session check.
        for (const item of entries) item.reject(error);
      }
    }
  };
}

function isDatabaseUnavailable(error) {
  return /^(08[A-Z0-9]{3}|53[0-9A-Z]{3}|57P0[123]|57014|XX000|E(?:CONNREFUSED|CONNRESET|TIMEDOUT|PIPE)|TENANT_BATCH_INVALID)$/.test(error?.code || "") ||
    /timeout exceeded when trying to connect|connection terminated|timeout acquiring a client/i.test(error?.message || "");
}
module.exports = {createReadBatcher,isDatabaseUnavailable};
