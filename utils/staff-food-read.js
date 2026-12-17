"use strict";

// Only the slug is a hint. No token, session, feature value or authorization
// decision is shared. A new request starts its own settings read and must pass
// authentication, principal binding, route permissions and plan enforcement.
function createStaffFoodRead(load) {
  const slugs = new Map();
  const pending = new WeakMap();

  function start(req, claims) {
    const path = String(req.originalUrl || req.url).split("?")[0];
    if (!(req.method === "GET" && /^\/api\/staff\/(?:orders|orders\/table-activity|orders\/active-table|support-requests|room-booking\/(?:rooms|operations|availability|bookings|advance-policy)|kds\/orders|tables\/floor)$/.test(path)) &&
        !(req.method === "POST" && /^\/api\/staff\/orders(?:\/[1-9]\d*\/items)?$/.test(path))) return;
    const key = JSON.stringify([claims.tenant_id, String(claims.property_id)]);
    const hint = slugs.get(key);
    if (!hint || hint.expires <= Date.now()) return;
    // Auth may deny the request before anyone awaits the settings.
    const result = Promise.resolve().then(() => load(hint.slug))
      .then(value => ({value}), error => ({failed:true,error}));
    pending.set(req, {key, slug:hint.slug, result});
  }

  async function read(req, slug) {
    const lookup = pending.get(req);
    pending.delete(req);
    if (!req.authSession || !req.tenant?.id || !req.property?.id ||
        req.property.slug !== slug || req.staffHotelSlug !== slug) return load(slug);
    const key = JSON.stringify([req.tenant.id, String(req.property.id)]);
    if (slugs.size >= 512 && !slugs.has(key)) slugs.delete(slugs.keys().next().value);
    slugs.set(key, {slug, expires:Date.now()+60000});
    if (!lookup || lookup.key !== key || lookup.slug !== slug) return load(slug);
    const result = await lookup.result;
    if (result.failed) throw result.error;
    return result.value;
  }
  return {start,read};
}

module.exports = {createStaffFoodRead};
