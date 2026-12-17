"use strict";

// Trend and item sales are independently authorized. Only share their
// overlapping data fetch for one session, hotel and identical date range.
// No settled result, permission or credential is cached.
function concurrentReportRead(load) {
  const active = new Map();
  return function read(req, input) {
    const {session_id, version} = req.authSession || {};
    if (!session_id || !req.tenant?.id || !req.property?.id || req.property.slug !== input.hotelSlug) {
      return load(input);
    }
    const key = JSON.stringify([session_id, version, req.tenant.id, req.property.id, input.hotelSlug, input.startDate]);
    const current = active.get(key);
    if (current && current.path !== req.path) return current.promise;
    const promise = load(input).finally(() => {
      if (active.get(key)?.promise === promise) active.delete(key);
    });
    active.set(key, {path:req.path, promise});
    return promise;
  };
}

module.exports = {concurrentReportRead};
