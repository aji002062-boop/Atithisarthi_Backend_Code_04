"use strict";

const { readTenantSnapshot } = require("./tenant-database");
const {
  buildHotelOrderingSettings
} = require("./hotel-ordering-settings");
const {
  normalizePropertySlug
} = require("./tenant-request-context");

const PUBLIC_HOTEL_PROFILE_JSON_SQL = `
  jsonb_build_object(
    'hotel_slug', profile.hotel_slug,
    'hotel_name', profile.hotel_name,
    'tagline', profile.tagline,
    'owner_whatsapp_number', profile.owner_whatsapp_number,
    'owner_upi_id', profile.owner_upi_id,
    'gst_percent', profile.gst_percent,
    'contact', profile.contact,
    'branding', profile.branding,
    'theme', profile.theme,
    'hero', profile.hero,
    'about', profile.about,
    'features', profile.features,
    'events', profile.events,
    'reservation', profile.reservation,
    'contact_section', profile.contact_section,
    'location', profile.location,
    'footer', profile.footer,
    'social', profile.social
  )
`;

function createTenantPublicHotelError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function normalizeScope(scope = {}, requestedSlug = "") {
  const propertySlug = normalizePropertySlug(scope.propertySlug);
  const normalizedRequestedSlug = normalizePropertySlug(requestedSlug);
  if (propertySlug !== normalizedRequestedSlug) {
    throw createTenantPublicHotelError(
      "TENANT_PUBLIC_HOTEL_SCOPE_CONFLICT",
      "Requested hotel does not match canonical tenant request context"
    );
  }
  return {
    tenantId: scope.tenantId,
    propertyId: scope.propertyId,
    propertySlug
  };
}

function getSinglePayload(result, label) {
  const rows = Array.isArray(result?.rows) ? result.rows : [];
  if (rows.length > 1) {
    throw createTenantPublicHotelError(
      "TENANT_PUBLIC_HOTEL_DATA_CONFLICT",
      `Multiple canonical ${label} rows were returned`
    );
  }
  return rows[0]?.payload || null;
}

// Called after current hostname and public access admission. Each entry
// is a fixed, single-column statement with the same three scope parameters.
// Keep the database order, duplicate detection and column allowlists intact.
async function readPublicRows(scope, statements, options) {
  if (options.transactionRunner) {
    return options.transactionRunner(
      {tenantId:scope.tenantId, propertyId:scope.propertyId},
      async client => {
        const results = [];
        for (const sql of statements) {
          results.push(await client.query(sql, [scope.tenantId, scope.propertyId, scope.propertySlug]));
        }
        return results;
      },
      {readOnly:true}
    );
  }
  if (statements.length === 1) {
    return [await readTenantSnapshot(scope, scope.propertySlug, statements[0])];
  }
  const fields = statements.map(sql => `ARRAY(${sql})`);
  const result = await readTenantSnapshot(scope, scope.propertySlug,
    `SELECT jsonb_build_array(${fields.join(", ")}) AS groups`);
  const groups = result.rows[0]?.groups;
  if (!Array.isArray(groups) || groups.length !== statements.length || !groups.every(Array.isArray)) {
    throw createTenantPublicHotelError("PUBLIC_READ_INVALID", "Incomplete public projection");
  }
  return groups.map(values => ({rows:values.map(payload => ({payload}))}));
}

const ORDERING_SQL = `SELECT to_jsonb(settings) AS payload
           FROM public.hotel_ordering_settings AS settings
          WHERE settings.tenant_id = $1::uuid
            AND settings.property_id = $2::bigint
            AND settings.hotel_slug = $3
          LIMIT 2`;
const PROFILE_SQL = `SELECT ${PUBLIC_HOTEL_PROFILE_JSON_SQL} AS payload
           FROM public.hotel_profiles AS profile
          WHERE profile.tenant_id = $1::uuid
            AND profile.property_id = $2::bigint
            AND profile.hotel_slug = $3
          LIMIT 2`;

async function fetchTenantPublicOrderingSettings(inputScope, requestedSlug, options = {}) {
  const scope = normalizeScope(inputScope, requestedSlug);
  const [result] = await readPublicRows(scope, [ORDERING_SQL], options);
  return buildHotelOrderingSettings(getSinglePayload(result, "ordering settings"), scope.propertySlug);
}

async function fetchTenantPublicHotelBundle(inputScope, requestedSlug, options = {}) {
  const scope = normalizeScope(inputScope, requestedSlug);
  const [profileResult, settingsResult] = await readPublicRows(scope, [PROFILE_SQL, ORDERING_SQL], options);
  const profile = getSinglePayload(profileResult, "hotel profile");
  return {
    profile,
    orderingSettings: buildHotelOrderingSettings(
      profile ? getSinglePayload(settingsResult, "ordering settings") : null, scope.propertySlug
    )
  };
}

module.exports = {
  readPublicRows,
  fetchTenantPublicHotelBundle,
  fetchTenantPublicOrderingSettings,
  getSinglePayload,
  normalizeScope
};
