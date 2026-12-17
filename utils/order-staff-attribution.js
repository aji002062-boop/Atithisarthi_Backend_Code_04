const { normalizeStaffRole, isStaffManagerRole } = require("./auth");

const ORDER_STAFF_ATTRIBUTION_COLUMNS = ["created_by_staff_id"];

function isMissingStaffAccessRelationError(error) {
  const code = String(error?.code || "").trim().toUpperCase();
  const details = `${error?.message || ""} ${error?.details || ""} ${error?.hint || ""}`
    .trim()
    .toLowerCase();

  return (
    code === "42P01" ||
    code === "PGRST205" ||
    (details.includes("hotel_staff_access") &&
      (details.includes("relation") ||
        details.includes("schema cache") ||
        details.includes("could not find")))
  );
}

function isMissingOrderStaffAttributionColumnsError(error) {
  const code = String(error?.code || "").trim().toUpperCase();
  const details = `${error?.message || ""} ${error?.details || ""} ${error?.hint || ""}`
    .trim()
    .toLowerCase();

  return (
    code === "PGRST204" ||
    (
      details.includes("could not find") &&
      ORDER_STAFF_ATTRIBUTION_COLUMNS.some((columnName) => details.includes(columnName))
    )
  );
}

function normalizeOrderCreatedByStaffId(value) {
  const normalizedValue = String(value || "").trim();

  if (!normalizedValue) {
    return null;
  }

  const parsedValue = Number.parseInt(normalizedValue, 10);
  return Number.isSafeInteger(parsedValue) && parsedValue > 0 ? parsedValue : null;
}

function buildResolvedStaffUserResponse(staffAccess = {}) {
  const role = normalizeStaffRole(staffAccess.role);

  return {
    id: String(staffAccess.id || "").trim(),
    hotelSlug: staffAccess.hotel_slug || "",
    displayName: staffAccess.display_name || "Staff",
    role,
    isManager: isStaffManagerRole(role)
  };
}

async function getOrderCreatedByStaffMap(supabase, orders = [], creator = null) {
  // A newly committed ticket can use the creator already resolved by session
  // validation. Never reuse this information across requests or for a list.
  const order = orders?.length === 1 ? orders[0] : null;
  const id = normalizeOrderCreatedByStaffId(order?.created_by_staff_id);
  if (id && creator?.principal_type === "hotel_staff" && creator.session_id &&
      creator.tenant_id && creator.property_id && creator.hotel_slug &&
      creator.role && creator.display_name &&
      String(id) === String(order.created_by_staff_id) &&
      String(id) === String(creator.principal_id) && order.hotel_slug === creator.hotel_slug &&
      (order.tenant_id == null || order.tenant_id === creator.tenant_id) &&
      (order.property_id == null || String(order.property_id) === String(creator.property_id))) {
    return new Map([[String(id), buildResolvedStaffUserResponse({
      id, hotel_slug: creator.hotel_slug, display_name: creator.display_name, role: creator.role
    })]]);
  }

  const staffIds = [...new Set(
    (orders || [])
      .map((order) => normalizeOrderCreatedByStaffId(order?.created_by_staff_id))
      .filter(Boolean)
  )];

  if (!staffIds.length) {
    return new Map();
  }

  const { data, error } = await supabase
    .from("hotel_staff_access")
    .select("id,hotel_slug,display_name,role")
    .in("id", staffIds);

  if (error) {
    if (isMissingStaffAccessRelationError(error)) {
      return new Map();
    }

    throw error;
  }

  return new Map(
    (data || []).map((staffAccess) => [
      String(staffAccess.id || "").trim(),
      buildResolvedStaffUserResponse(staffAccess)
    ])
  );
}

function getOrderCreatedByStaffResponse(order = {}, staffById = new Map()) {
  const createdByStaffId = normalizeOrderCreatedByStaffId(order.created_by_staff_id);

  if (!createdByStaffId) {
    return null;
  }

  return (
    staffById.get(String(createdByStaffId)) || {
      id: String(createdByStaffId),
      hotelSlug: order.hotel_slug || "",
      displayName: "",
      role: "",
      isManager: false
    }
  );
}

module.exports = {
  buildResolvedStaffUserResponse,
  getOrderCreatedByStaffMap,
  getOrderCreatedByStaffResponse,
  isMissingOrderStaffAttributionColumnsError,
  normalizeOrderCreatedByStaffId
};
