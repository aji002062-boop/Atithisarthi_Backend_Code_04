"use strict";

const PUBLIC_ROUTE_CACHE_TTL_MS = 30 * 1000;
const PUBLIC_ROUTE_CACHE_MAX_ENTRIES = 512;
const publicRouteCache = new Map();

function getCachedPublicRoutePayload(cacheKey) {
  const cachedEntry = publicRouteCache.get(String(cacheKey || ""));

  if (!cachedEntry) {
    return null;
  }

  if (cachedEntry.expiresAt <= Date.now()) {
    publicRouteCache.delete(String(cacheKey || ""));
    return null;
  }

  return cachedEntry.payload;
}

function setCachedPublicRoutePayload(cacheKey, payload) {
  const now = Date.now();
  for (const [key, entry] of publicRouteCache) {
    if (entry.expiresAt <= now) publicRouteCache.delete(key);
  }
  publicRouteCache.delete(String(cacheKey || ""));
  while (publicRouteCache.size >= PUBLIC_ROUTE_CACHE_MAX_ENTRIES) {
    publicRouteCache.delete(publicRouteCache.keys().next().value);
  }
  publicRouteCache.set(String(cacheKey || ""), {
    expiresAt: now + PUBLIC_ROUTE_CACHE_TTL_MS,
    payload
  });
}

function invalidateCachedPublicRoutePrefix(prefix = "") {
  const normalizedPrefix = String(prefix || "").trim();
  if (!normalizedPrefix) return 0;
  let removed = 0;
  for (const cacheKey of publicRouteCache.keys()) {
    if (cacheKey.startsWith(normalizedPrefix)) {
      publicRouteCache.delete(cacheKey);
      removed += 1;
    }
  }
  return removed;
}

function invalidatePublicRoomsCache(hotelSlug = "") {
  const normalizedHotelSlug = String(hotelSlug || "").trim();
  if (!normalizedHotelSlug) return 0;
  return invalidateCachedPublicRoutePrefix(`rooms:${normalizedHotelSlug}:`);
}
function invalidatePublicTestimonialsCache(hotelSlug = "") {
  const normalizedHotelSlug = String(hotelSlug || "").trim();
  if (!normalizedHotelSlug) {
    return false;
  }

  const legacy = publicRouteCache.delete(`testimonials:${normalizedHotelSlug}`);
  return invalidateCachedPublicRoutePrefix(`testimonials:${normalizedHotelSlug}:`) > 0 || legacy;
}
function invalidatePublicMenuCache(hotelSlug = "") {
  const normalizedHotelSlug = String(hotelSlug || "").trim();
  if (!normalizedHotelSlug) return false;
  const legacy = publicRouteCache.delete(`menu:${normalizedHotelSlug}`);
  return invalidateCachedPublicRoutePrefix(`menu:${normalizedHotelSlug}:`) > 0 || legacy;
}

module.exports = {
  PUBLIC_ROUTE_CACHE_TTL_MS,
  PUBLIC_ROUTE_CACHE_MAX_ENTRIES,
  getCachedPublicRoutePayload,
  invalidateCachedPublicRoutePrefix,
  invalidatePublicMenuCache,
  invalidatePublicRoomsCache,
  invalidatePublicTestimonialsCache,
  setCachedPublicRoutePayload
};
