"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm"), { createRequire } = require("node:module");
const root = path.resolve(__dirname, "../..");
const { normalizeTenantResolveHost, publicIdentityCacheKey, createCanonicalPublicReadClient } = require("../../utils/public-identity-cache");
const cache = require("../../utils/public-route-cache");
const TENANT = "11111111-1111-4111-8111-111111111111";
const hotel = (extra = {}) => ({ id: "7", tenant_id: TENANT, slug: "fixture-hotel", primary_domain: "hotel.example.com", subdomain: "fixture-hotel", is_active: true, sh_guest_release: "legacy", ...extra });
function load(relative, mocks) {
  const filename = path.join(root, relative), module = { exports: {} }, localRequire = createRequire(filename);
  vm.runInNewContext("(function(require,module,exports){" + fs.readFileSync(filename, "utf8") + "\n})", { URL, console, Buffer, process: { env: {} } })(
    name => Object.hasOwn(mocks, name) ? mocks[name] : localRequire(name), module, module.exports);
  return module.exports;
}
function database(initial) {
  let rows = initial, calls = [];
  return { calls, setRows: value => { rows = value; }, supabase: { from(table) {
    const filters = []; calls.push({ table, filters });
    return { select() { return this; }, eq(key, value) { filters.push([key, value]); return this; },
      ilike(key, value) {
        if (/[%_*]/.test(value)) throw new Error("Expected a literal hostname");
        filters.push([key, value.toLowerCase(), "ilike"]); return this;
      },
      async maybeSingle() {
      const result = rows.filter(row => filters.every(([key, value, op]) =>
        (op === "ilike" ? row[key]?.toLowerCase() : row[key]) === value));
      return result.length > 1 ? { error: new Error("conflicting canonical rows") } : { data: result[0] || null, error: null };
    } };
  } } };
}
function access(db, environment = { task8DomainPublicationReadsEnabled: true }, tenantDatabase = {
  withTenantTransaction: async (_scope, work) => work({ query: async () => ({ rows: [{ result: { effectVersion: 1, mode: "test", productionActivationApproved: false } }] }) })
}) {
  return load("utils/public-hotel-access.js", {
    "./supabase": { supabase: db.supabase }, "../config/env": { env: environment }, "./tenant-database": tenantDatabase,
    "./tenant-request-context": { attachTenantRequestContext(req, value) { req.canonical = value; } }
  });
}
function tenant(db, aliases = []) {
  let handler;
  const publicAccess = access(db, { task8DomainPublicationReadsEnabled: true });
  const router = load("routes/tenant.js", {
    express: { Router: () => ({ get(_path, fn) { handler = fn; } }) }, "../utils/supabase": { supabase: db.supabase },
    "../config/env": { env: { task8DomainPublicationReadsEnabled: true } },
    "../utils/public-hotel-access": {
      normalizePublicHostname: publicAccess.normalizePublicHostname,
      parseConfiguredTenantHostAliases: () => aliases,
      resolveConfiguredTenantHostAlias: hostname => aliases.find(entry => entry.hostname === hostname)?.hotelSlug || "",
      isTrustedConfiguredSubdomainHost: host => host.endsWith(".serve.example.com") && host.split(".").length === 4,
      extractConfiguredSubdomainLabel: host => host.split(".")[0]
    }
  });
  assert.ok(router);
  return async host => {
    const out = { status: 200, headers: {} };
    await handler({ query: { host } }, { set(key, value) { out.headers[key] = value; }, status(value) { out.status = value; return this; }, json(value) { out.body = value; return this; } });
    return out;
  };
}

test("hostname resolution retains literal www and case-normalizes only", () => {
  assert.equal(normalizeTenantResolveHost("WWW.Hotel.Example.COM"), "www.hotel.example.com");
  assert.equal(normalizeTenantResolveHost("hotel.example.com"), "hotel.example.com");
});
for (const host of [undefined, ["hotel.example.com"], {}, "https://hotel.example.com", "hotel.example.com/path", "hotel.example.com:443",
  "hotel.example.com.", " hotel.example.com", "hotel.example.com ", "user@hotel.example.com", "127.0.0.1", "localhost", "x.localhost", "x.local", "a..example.com", "*.example.com", "hÃ´tel.example.com", "hotel%2eexample.com"]) {
  test("ambiguous hostname rejected: " + String(host), () => assert.equal(normalizeTenantResolveHost(host), ""));
}
test("canonical routing sees suspension on the next request, including negative no-store response", async () => {
  const db = database([hotel()]), resolve = tenant(db);
  assert.equal((await resolve("hotel.example.com")).status, 200);
  db.setRows([hotel({ is_active: false })]);
  const denied = await resolve("hotel.example.com"); assert.equal(denied.status, 404); assert.equal(denied.headers["Cache-Control"], "no-store");
  assert.equal(db.calls.length, 2);
});
test("literal custom hostname cannot borrow www or an arbitrary subdomain", async () => {
  const db = database([hotel()]), resolve = tenant(db);
  assert.equal((await resolve("www.hotel.example.com")).status, 404);
  assert.equal((await resolve("fixture-hotel.attacker.example.com")).status, 404);
  assert.equal((await resolve("fixture-hotel.serve.example.com")).status, 200);
});
test("exact configured preview alias resolves only its configured active property", async () => {
  const db = database([hotel()]), resolve = tenant(db, [{ hostname: "preview.example.com", hotelSlug: "fixture-hotel" }]);
  assert.equal((await resolve("preview.example.com")).status, 200);
  assert.equal((await resolve("www.preview.example.com")).status, 404);
  db.setRows([hotel({ is_active: false })]); assert.equal((await resolve("preview.example.com")).status, 404);
});
test("commercial sites follow the current release on their exact domain and never on a preview alias", async () => {
  const db = database([]), resolve = tenant(db, [{ hostname: "preview.example.com", hotelSlug: "fixture-hotel" }]);
  for (const release of ["on", "cash", "off", null]) {
    db.setRows([hotel({ primary_domain: "Hotel.Example.COM", sh_guest_release: release })]);
    const result = await resolve("hotel.example.com");
    assert.equal(result.status, release === "on" || release === "cash" ? 200 : 404);
    assert.equal(result.headers["Cache-Control"], "no-store");
    assert.equal(result.body.hotel?.sh_guest_release, undefined);
    assert.equal((await resolve("preview.example.com")).status, 404);
    assert.equal((await resolve("fixture-hotel.serve.example.com")).status, 404);
  }
});
test("duplicate custom mappings fail closed instead of selecting one tenant", async () => {
  const db = database([hotel(), hotel({ id: "9", tenant_id: "22222222-2222-4222-8222-222222222222" })]);
  const result = await tenant(db)("hotel.example.com"); assert.equal(result.status, 500); assert.equal(result.headers["Cache-Control"], "no-store");
});
test("malformed or repeated host query values cannot cause a canonical database lookup", async () => {
  const db = database([hotel()]), resolve = tenant(db);
  for (const value of [["hotel.example.com", "other.example.com"], "https://hotel.example.com", "hotel.example.com:443"]) assert.equal((await resolve(value)).status, 400);
  assert.equal(db.calls.length, 0);
});
test("hotel access always rereads scope and active state after canonical changes", async () => {
  const db = database([hotel()]), api = access(db);
  assert.equal((await api.fetchPublicHotelAccess("fixture-hotel")).is_active, true);
  db.setRows([hotel({ is_active: false })]);
  assert.equal((await api.fetchPublicHotelAccess("fixture-hotel")).is_active, false);
  db.setRows([hotel({ id: "9", tenant_id: "22222222-2222-4222-8222-222222222222" })]);
  assert.equal((await api.fetchPublicHotelAccess("fixture-hotel")).id, "9"); assert.equal(db.calls.length, 3);
});
test("admission detects deactivation even when publication reads are off", async () => {
  const db = database([hotel()]), api = access(db, { task8DomainPublicationReadsEnabled: false });
  assert.equal((await api.fetchPublicHotelAccess("fixture-hotel")).is_active, true);
  db.setRows([hotel({ is_active: false })]);
  assert.equal((await api.fetchPublicHotelAccess("fixture-hotel")).is_active, false);
  assert.equal(db.calls.length, 2);
});
test("publication revision uses the restricted tenant scope and enters every cache identity", async () => {
  const calls = [], db = database([hotel()]);
  const api = access(db, { task8DomainPublicationReadsEnabled: true }, {
    async withTenantTransaction(context, work, options) {
      calls.push({ context, options });
      return work({ async query(sql, values) {
        calls.push({ sql, values });
        return { rows: [{ result: { effectVersion: 4, mode: "test", productionActivationApproved: false } }] };
      } });
    }
  });
  const current = await api.fetchPublicHotelAccess("fixture-hotel");
  assert.equal(current.publicationEffectVersion, 4);
  assert.equal(JSON.stringify(calls[0]), JSON.stringify({ context: { tenantId: TENANT, propertyId: "7" }, options: { readOnly: true, statementTimeoutMs: 2000 } }));
  assert.match(calls[1].sql, /saas_domain_publication_test\.scope_revision\(\$1::uuid,\$2::bigint\)/);
  assert.equal(JSON.stringify(calls[1].values), JSON.stringify([TENANT, "7"]));
  assert.notEqual(publicIdentityCacheKey("menu", current), publicIdentityCacheKey("menu", hotel()));
});
test("publication revision fails closed on bad or missing revision output", async () => {
  for (const result of [null, { effectVersion: -1, mode: "test", productionActivationApproved: false },
    { effectVersion: 1.5, mode: "test", productionActivationApproved: false },
    { effectVersion: 1, mode: "live", productionActivationApproved: false },
    { effectVersion: 1, mode: "test", productionActivationApproved: true }]) {
    const api = access(database([hotel()]), { task8DomainPublicationReadsEnabled: true }, {
      async withTenantTransaction(_context, work) { return work({ async query() { return { rows: [{ result }] }; } }); }
    });
    await assert.rejects(api.fetchPublicHotelAccess("fixture-hotel"), /PUBLIC_DOMAIN_REVISION_UNCONFIRMED/);
  }
  const unavailable = access(database([hotel()]), { task8DomainPublicationReadsEnabled: true }, {
    async withTenantTransaction() { throw new Error("MISSING_PUBLICATION_ADDON"); }
  });
  await assert.rejects(unavailable.fetchPublicHotelAccess("fixture-hotel"), /MISSING_PUBLICATION_ADDON/);
});
test("inactive canonical property is denied before content or attached scope", async () => {
  const api = access(database([hotel({ is_active: false })])), req = { headers: {} }; let status;
  assert.equal(await api.ensurePublicHotelAccess(req, { status(value) { status = value; return this; }, json() {} }, "fixture-hotel"), null);
  assert.equal(status, 404); assert.equal(req.canonical, undefined);
});
test("two literal www/apex properties cannot borrow each other's Origin admission", () => {
  const api = access(database([]));
  const apex = hotel({ primary_domain: "hotel.example.com", subdomain: null });
  const www = hotel({ id: "9", slug: "www-hotel", primary_domain: "www.hotel.example.com", subdomain: null });
  assert.equal(api.doesOriginMatchHotel("www.hotel.example.com", apex), false);
  assert.equal(api.doesOriginMatchHotel("hotel.example.com", www), false);
  assert.equal(api.doesOriginMatchHotel("hotel.example.com", apex), true);
  assert.equal(api.doesOriginMatchHotel("www.hotel.example.com", www), true);
  assert.equal(api.extractPublicRequestOriginHost({ headers: { origin: "https://www.hotel.example.com" } }), "www.hotel.example.com");
});
test("admin input and domain settings both preserve literal www", () => {
  const admin = path.join(root, "../frontend/js/admin.js");
  if (fs.existsSync(admin)) {
    // Also exercise the browser editor when the frontend checkout is adjacent.
    const source = fs.readFileSync(admin, "utf8");
    const editorSource = source.match(/function normalizeHotelPrimaryDomainInput\(value = ""\) \{[\s\S]*?\n\}/)?.[0]; assert.ok(editorSource);
    const editor = vm.runInNewContext("(" + editorSource + ")");
    assert.equal(editor("https://WWW.hotel.example.com/path"), "www.hotel.example.com");
  }
  const api = access(database([]), { task8DomainPublicationReadsEnabled: true });
  const settings = load("utils/hotel-domain-settings.js", { "./public-hotel-access": api, "../config/env": { env: { task8DomainHttpEnabled: true } } });
  assert.equal(settings.validateHotelDomainSettings({ primaryDomain: "www.hotel.example.com" }).values.primaryDomain, "www.hotel.example.com");
  for (const value of ["bad..example.com", "*.example.com", "-hotel.example.com", "hotel.example.com.", "127.0.0.1"]) assert.equal(settings.validateHotelDomainSettings({ primaryDomain: value }).ok, false);
});
test("content cache partitions reassigned tenant, property and hostname identities", () => {
  const key = publicIdentityCacheKey("menu", hotel()); cache.setCachedPublicRoutePayload(key, { marker: "old-tenant" });
  for (const updated of [hotel({ tenant_id: "22222222-2222-4222-8222-222222222222" }), hotel({ id: "9" }), hotel({ primary_domain: "new.example.com" }), hotel({ subdomain: "new-label" })]) {
    const next = publicIdentityCacheKey("menu", updated); assert.notEqual(next, key); assert.equal(cache.getCachedPublicRoutePayload(next), null);
  }
  assert.deepEqual(cache.getCachedPublicRoutePayload(key), { marker: "old-tenant" }); cache.invalidatePublicMenuCache("fixture-hotel");
});
test("publication effect changes partition otherwise identical property content", () => {
  const base = hotel(), key = publicIdentityCacheKey("menu", base);
  assert.notEqual(publicIdentityCacheKey("menu", { ...base, publicationEffectVersion: 1 }), key);
  assert.notEqual(publicIdentityCacheKey("menu", { ...base, publicationEffectVersion: 4 }), key);
  for (const publicationEffectVersion of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "4"]) {
    assert.throws(() => publicIdentityCacheKey("menu", { ...base, publicationEffectVersion }), /PUBLIC_CANONICAL_SCOPE_REQUIRED/);
  }
});
test("cache admission refuses missing scope, inactive property and oversized suffix", () => {
  for (const bad of [hotel({ id: "" }), hotel({ id: "9223372036854775808" }), hotel({ tenant_id: "" }), hotel({ slug: "../other" }), hotel({ is_active: false })]) {
    assert.throws(() => publicIdentityCacheKey("menu", bad), /PUBLIC_CANONICAL_SCOPE_REQUIRED/);
  }
  assert.throws(() => publicIdentityCacheKey("other", hotel()), /PUBLIC_CANONICAL_SCOPE_REQUIRED/);
  assert.throws(() => publicIdentityCacheKey("menu", hotel(), "x".repeat(4097)), /PUBLIC_CANONICAL_SCOPE_REQUIRED/);
});
test("existing menu, testimonials and rooms invalidators remove every scoped variant without prefix bleed", () => {
  for (const kind of ["menu", "testimonials", "rooms"]) {
    const first = publicIdentityCacheKey(kind, hotel()), second = publicIdentityCacheKey(kind, hotel({ id: "9" }));
    const other = publicIdentityCacheKey(kind, hotel({ slug: "fixture-hotel-other" }));
    for (const key of [first, second, other]) cache.setCachedPublicRoutePayload(key, { ok: true });
    cache[{ menu: "invalidatePublicMenuCache", testimonials: "invalidatePublicTestimonialsCache", rooms: "invalidatePublicRoomsCache" }[kind]]("fixture-hotel");
    assert.equal(cache.getCachedPublicRoutePayload(first), null); assert.equal(cache.getCachedPublicRoutePayload(second), null); assert.deepEqual(cache.getCachedPublicRoutePayload(other), { ok: true });
    cache.invalidateCachedPublicRoutePrefix(kind + ":fixture-hotel-other:");
  }
});
test("cache retains a bounded number of scoped server-side payloads", () => {
  const prefix = "capacity-synthetic:scope:";
  for (let index = 0; index <= cache.PUBLIC_ROUTE_CACHE_MAX_ENTRIES; index++) cache.setCachedPublicRoutePayload(prefix + index, index);
  assert.equal(cache.getCachedPublicRoutePayload(prefix + "0"), null); assert.equal(cache.getCachedPublicRoutePayload(prefix + cache.PUBLIC_ROUTE_CACHE_MAX_ENTRIES), cache.PUBLIC_ROUTE_CACHE_MAX_ENTRIES);
  cache.invalidateCachedPublicRoutePrefix(prefix);
});
test("canonical legacy reader excludes stale rows that reuse a property slug", async () => {
  const db = database([hotel({ marker: "current", property_id: "7" }), hotel({ id: "old", marker: "old-property", property_id: "9" }),
    hotel({ id: "other", marker: "other-tenant", tenant_id: "22222222-2222-4222-8222-222222222222", property_id: "7" })]);
  const identity = hotel(), client = createCanonicalPublicReadClient(db.supabase, identity); identity.tenant_id = "22222222-2222-4222-8222-222222222222";
  const out = await client.from("menu_items").select("marker").eq("slug", "fixture-hotel").maybeSingle();
  assert.equal(out.error, null); assert.equal(out.data.marker, "current");
  assert.deepEqual(db.calls[0].filters.slice(0, 2), [["tenant_id", TENANT], ["property_id", "7"]]);
  assert.equal(client.rpc, undefined); assert.equal(client.from("rooms").update, undefined);
  assert.throws(() => client.from("admin_users"), /PUBLIC_CANONICAL_TABLE_REJECTED/);
});
test("scoped ordering read cannot consume the legacy slug cache and missing canonical settings fail closed", async () => {
  let globalReads = 0;
  const legacy = database([hotel({ hotel_slug: "fixture-hotel", property_id: "7", cash_on_delivery_enabled: false })]);
  const api = load("utils/hotel-ordering-settings.js", { "./supabase": { supabase: { from(...args) { globalReads++; return legacy.supabase.from(...args); } } } });
  assert.equal((await api.fetchHotelOrderingSettings("fixture-hotel")).cashOnDeliveryEnabled, false);
  const canonical = database([hotel({ hotel_slug: "fixture-hotel", property_id: "7", cash_on_delivery_enabled: true })]);
  const client = createCanonicalPublicReadClient(canonical.supabase, hotel());
  assert.equal((await api.fetchHotelOrderingSettings("fixture-hotel", { supabaseClient: client })).cashOnDeliveryEnabled, true);
  canonical.setRows([]); await assert.rejects(api.fetchHotelOrderingSettings("fixture-hotel", { supabaseClient: client }), /PUBLIC_CANONICAL_ORDERING_SETTINGS_REQUIRED/);
  assert.equal(globalReads, 1);
});
test("public content caches stay scoped internally and forbid shared HTTP caching", () => {
  for (const relative of ["routes/public.js", "routes/public-room-booking.js"]) {
    const source = fs.readFileSync(path.join(root, relative), "utf8");
    assert.match(source, /publicIdentityCacheKey/); assert.match(source, /const PUBLIC_\w+_CACHE_CONTROL = "no-store"/);
    assert.doesNotMatch(source, /public, max-age=/);
    assert.match(source, /router\.use\([\s\S]*?Cache-Control/);
    assert.doesNotMatch(source, /const cacheKey = `(?:hotel|menu|gallery|testimonials|popup-notification|rooms):\$\{canonicalSlug\}/);
  }
});
