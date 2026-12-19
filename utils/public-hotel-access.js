const { supabase } = require("./supabase");
const { env } = require("../config/env");
const {
  attachTenantRequestContext
} = require("./tenant-request-context");

const { matchesRelease } = require("../saas/site-origin");
const verifiedSite = Symbol("verifiedSite");

const PUBLIC_HOTEL_ACCESS_FIELDS = [
  "id",
  "tenant_id",
  "slug",
  "primary_domain",
  "subdomain",
  "is_active",
  "sh_guest_release"
].join(",");

function normalizePublicText(value = "", maxLength = 255) {
  return typeof value === "string"
    ? value.trim().slice(0, maxLength)
    : "";
}

function normalizePublicHostname(value = "") {
  const candidate = normalizePublicText(value, 2000);

  if (!candidate || candidate === "null") {
    return "";
  }

  try {
    const parsedUrl = new URL(candidate);
    return String(parsedUrl.hostname || "")
      .trim()
      .toLowerCase();
  } catch {
    return candidate
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/\/.*$/, "");
  }
}

function isLocalPublicHostname(hostname = "") {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "0.0.0.0" ||
    hostname.endsWith(".localhost")
  );
}

function normalizePublicHotelSlug(value = "") {
  const slug = normalizePublicText(value, 120).toLowerCase();
  return /^[a-z0-9](?:[a-z0-9-]{0,118}[a-z0-9])?$/.test(slug)
    ? slug
    : "";
}

function isValidPublicAliasHostname(hostname = "") {
  if (!hostname || hostname.length > 253 || !hostname.includes(".")) {
    return false;
  }

  return hostname.split(".").every(
    (label) =>
      label.length > 0 &&
      label.length <= 63 &&
      /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
  );
}

function parseConfiguredTenantHostAliases(
  value = env.publicTenantHostAliases
) {
  const aliasesByHost = new Map();

  String(value || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .forEach((entry) => {
      const separatorIndex = entry.indexOf("=");

      if (separatorIndex <= 0) {
        return;
      }

      const rawHostname = entry
        .slice(0, separatorIndex)
        .trim()
        .toLowerCase();
      const hostname = normalizePublicHostname(rawHostname);
      const hotelSlug = normalizePublicHotelSlug(
        entry.slice(separatorIndex + 1)
      );

      if (
        rawHostname !== hostname ||
        !isValidPublicAliasHostname(hostname) ||
        isLocalPublicHostname(hostname) ||
        !hotelSlug ||
        aliasesByHost.has(hostname)
      ) {
        return;
      }

      aliasesByHost.set(hostname, hotelSlug);
    });

  return [...aliasesByHost.entries()].map(([hostname, hotelSlug]) => ({
    hostname,
    hotelSlug
  }));
}

function resolveConfiguredTenantHostAlias(hostname = "") {
  const normalizedHostname = normalizePublicHostname(hostname);
  const alias = parseConfiguredTenantHostAliases().find(
    (entry) => entry.hostname === normalizedHostname
  );

  return alias?.hotelSlug || "";
}

function getConfiguredTenantAliasOrigins() {
  return parseConfiguredTenantHostAliases().map(
    ({ hostname }) => `https://${hostname}`
  );
}

function parseConfiguredPublicHosts() {
  const configuredValues = [env.frontendUrl, env.frontendOrigins]
    .flatMap((value) => String(value || "").split(","))
    .map((value) => normalizePublicHostname(value))
    .filter(Boolean)
    .filter((hostname) => !isLocalPublicHostname(hostname));

  return [...new Set(configuredValues)];
}

function getTrustedPublicSubdomainParentHosts() {
  const parentHosts = new Set();

  parseConfiguredPublicHosts().forEach((hostname) => {
    const labels = hostname.split(".").filter(Boolean);

    if (labels.length >= 3) {
      parentHosts.add(labels.slice(1).join("."));
    }
  });

  return [...parentHosts];
}

function extractConfiguredSubdomainLabel(hostname = "") {
  const normalizedHostname = normalizePublicHostname(hostname);
  const labels = normalizedHostname.split(".").filter(Boolean);

  return labels.length >= 3 ? labels[0] : "";
}

function isTrustedConfiguredSubdomainHost(hostname = "") {
  const normalizedHostname = normalizePublicHostname(hostname);

  if (!normalizedHostname || isLocalPublicHostname(normalizedHostname)) {
    return false;
  }

  const labels = normalizedHostname.split(".").filter(Boolean);

  if (labels.length < 3) {
    return false;
  }

  const parentHost = labels.slice(1).join(".");

  return getTrustedPublicSubdomainParentHosts().includes(parentHost);
}

async function admitGuestSite(req, host) {
  const {data,error}=await supabase.from("hotels").select(PUBLIC_HOTEL_ACCESS_FIELDS)
    .ilike("primary_domain",host).eq("is_active",true).maybeSingle();
  if (error || !matchesRelease(data,host)) return false;
  req[verifiedSite]=data;
  return true;
}

async function fetchPublicHotelAccess(slug = "", req) {
  const normalizedSlug = normalizePublicHotelSlug(slug);

  if (!normalizedSlug) {
    return null;
  }

  // Admission is always a fresh canonical read. An in-process TTL cannot
  // coordinate suspension or hostname/slug reassignment across API replicas.
  const admitted=req?.[verifiedSite];
  if (admitted && admitted.slug !== normalizedSlug) return null;
  const { data, error } = admitted ? {data:admitted} : await supabase
    .from("hotels")
    .select(PUBLIC_HOTEL_ACCESS_FIELDS)
    .eq("slug", normalizedSlug)
    .maybeSingle();

  if (error) {
    throw error;
  }

  if (!data) {
    return null;
  }

  if (data.slug !== normalizedSlug) {
    throw Object.assign(new Error("PUBLIC_CANONICAL_SCOPE_MISMATCH"), { code: "PUBLIC_CANONICAL_SCOPE_MISMATCH" });
  }

  // During the opt-in publication rollout, the restricted tenant database
  // contributes a committed effect revision to every replica's cache key.
  // The default path does not require the Task 8 addon to be installed.
  if (env.task8DomainPublicationReadsEnabled === true) {
    const { withTenantTransaction } = require("./tenant-database");
    const revision = await withTenantTransaction(
      { tenantId: data.tenant_id, propertyId: data.id },
      async client => {
        const result = await client.query(
          "SELECT saas_domain_publication_test.scope_revision($1::uuid,$2::bigint) AS result",
          [data.tenant_id, String(data.id)]
        );
        return result.rows?.[0]?.result ?? null;
      },
      { readOnly: true, statementTimeoutMs: 2000 }
    );
    if (!revision || !Number.isSafeInteger(revision.effectVersion) || revision.effectVersion < 0
      || revision.mode !== "test" || revision.productionActivationApproved !== false) {
      throw Object.assign(new Error("PUBLIC_DOMAIN_REVISION_UNCONFIRMED"), { code: "PUBLIC_DOMAIN_REVISION_UNCONFIRMED" });
    }
    return { ...data, publicationEffectVersion: revision.effectVersion };
  }

  return data;
}

function extractPublicRequestOriginHost(req) {
  const originHeader = normalizePublicText(req?.headers?.origin, 2000);
  const refererHeader = normalizePublicText(req?.headers?.referer, 2000);

  return (
    normalizePublicHostname(originHeader) ||
    normalizePublicHostname(refererHeader)
  );
}

function doesOriginMatchHotel(originHost = "", hotel = {}) {
  const normalizedOriginHost = normalizePublicHostname(originHost);

  if (hotel.sh_guest_release==="on" || hotel.sh_guest_release==="cash") {
    return !normalizedOriginHost || matchesRelease(hotel,normalizedOriginHost);
  }
  if (!normalizedOriginHost || isLocalPublicHostname(normalizedOriginHost)) {
    return true;
  }

  const primaryDomain = normalizePublicHostname(hotel.primary_domain || "");
  const subdomain = normalizePublicText(hotel.subdomain || "", 120).toLowerCase();
  const aliasedHotelSlug = resolveConfiguredTenantHostAlias(
    normalizedOriginHost
  );

  if (
    aliasedHotelSlug &&
    aliasedHotelSlug === normalizePublicHotelSlug(hotel.slug || "")
  ) {
    return true;
  }

  if (!primaryDomain && !subdomain) {
    return true;
  }

  if (primaryDomain && normalizedOriginHost === primaryDomain) {
    return true;
  }

  if (
    subdomain &&
    isTrustedConfiguredSubdomainHost(normalizedOriginHost) &&
    extractConfiguredSubdomainLabel(normalizedOriginHost) === subdomain
  ) {
    return true;
  }

  return false;
}

async function ensurePublicHotelAccess(req, res, slug = "", options = {}) {
  const normalizedOptions =
    options && typeof options === "object" && !Array.isArray(options)
      ? options
      : {};
  const notFoundMessage =
    normalizePublicText(normalizedOptions.notFoundMessage, 160) ||
    "Hotel is not publicly available";
  const forbiddenMessage =
    normalizePublicText(normalizedOptions.forbiddenMessage, 200) ||
    "This hotel content is not available for the current origin";
  const hotelAccess = await fetchPublicHotelAccess(slug,req);

  if (hotelAccess?.is_active !== true || !["legacy","on","cash"].includes(hotelAccess.sh_guest_release)) {
    res.status(404).json({
      success: false,
      message: notFoundMessage
    });
    return null;
  }

  const originHost = extractPublicRequestOriginHost(req);

  if (!doesOriginMatchHotel(originHost, hotelAccess)) {
    res.status(403).json({
      success: false,
      message: forbiddenMessage
    });
    return null;
  }

  attachTenantRequestContext(req, {
    tenantId: hotelAccess.tenant_id,
    propertyId: hotelAccess.id,
    propertySlug: hotelAccess.slug,
    source: "public_hotel_access"
  });

  return hotelAccess;
}

module.exports = {
  admitGuestSite,
  doesOriginMatchHotel,
  ensurePublicHotelAccess,
  extractPublicRequestOriginHost,
  fetchPublicHotelAccess,
  extractConfiguredSubdomainLabel,
  getConfiguredTenantAliasOrigins,
  isLocalPublicHostname,
  isTrustedConfiguredSubdomainHost,
  getTrustedPublicSubdomainParentHosts,
  normalizePublicHostname,
  normalizePublicText,
  parseConfiguredTenantHostAliases,
  resolveConfiguredTenantHostAlias
};
