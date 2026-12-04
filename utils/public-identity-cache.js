"use strict";

const { createHash } = require("node:crypto");
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,118}[a-z0-9])?$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const KINDS = new Set(["hotel", "menu", "gallery", "testimonials", "popup-notification", "rooms"]);

// A DNS hostname is a literal mapping key. URL syntax, www removal, ports,
// trailing dots and numeric/local addresses cannot silently select another key.
function normalizeTenantResolveHost(value) {
  if (typeof value !== "string" || value.length > 253 || value !== value.trim()) return "";
  const host = value.toLowerCase();
  if (!host.includes(".") || !/[a-z]/.test(host.split(".").at(-1))) return "";
  if (!host.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return "";
  if (host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".invalid")) return "";
  return host;
}

// Called only after fresh canonical access admission. Reusing a slug, moving a
// property between tenants or changing its mapping cannot reuse another scope's
// cached payload. Invalidation still uses the existing kind:slug: prefix.
function publicIdentityCacheKey(kind, hotel, suffix = "") {
  const propertyId = String(hotel?.id ?? "");
  const publicationEffectVersion = hotel?.publicationEffectVersion ?? 0;
  if (!KINDS.has(kind) || !SLUG.test(hotel?.slug || "") || !UUID.test(hotel?.tenant_id || "")
      || !/^[1-9][0-9]{0,18}$/.test(propertyId) || BigInt(propertyId) > 9223372036854775807n
      || !Number.isSafeInteger(publicationEffectVersion) || publicationEffectVersion < 0
      || hotel.is_active !== true || typeof suffix !== "string" || suffix.length > 4096) {
    throw Object.assign(new Error("PUBLIC_CANONICAL_SCOPE_REQUIRED"), { code: "PUBLIC_CANONICAL_SCOPE_REQUIRED" });
  }
  const identity = [hotel.tenant_id.toLowerCase(), propertyId, hotel.slug,
    hotel.primary_domain ?? "", hotel.subdomain ?? "", publicationEffectVersion];
  const digest = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  return `${kind}:${hotel.slug}:scope:${digest}${suffix ? ":" + suffix : ""}`;
}

const PUBLIC_READ_TABLES = new Set(["hotel_profiles", "hotel_ordering_settings", "hotel_feature_settings", "menu_items", "menu_categories",
  "menu_combo_items", "menu_combo_settings", "gallery_items", "testimonials", "hotel_popup_notifications", "rooms", "room_types",
  "room_images", "room_bookings", "room_maintenance", "room_rate_plans", "hotel_room_tax_settings", "room_tax_rules"]);
function createCanonicalPublicReadClient(client, hotel) {
  publicIdentityCacheKey("hotel", hotel);
  if (typeof client?.from !== "function") throw new Error("PUBLIC_CANONICAL_CLIENT_REQUIRED");
  const tenantId = hotel.tenant_id.toLowerCase(), propertyId = String(hotel.id);
  return Object.freeze({ from(table) {
    if (!PUBLIC_READ_TABLES.has(table)) throw new Error("PUBLIC_CANONICAL_TABLE_REJECTED");
    const query = client.from(table);
    return Object.freeze({ select(...args) {
      return query.select(...args).eq("tenant_id", tenantId).eq("property_id", propertyId);
    } });
  } });
}

module.exports = { normalizeTenantResolveHost, publicIdentityCacheKey, createCanonicalPublicReadClient };
