"use strict";

const { withTenantTransaction, readStaffSnapshot } = require("./tenant-database");
const {
  normalizeHotelFeatureConfig
} = require("./hotel-feature-settings");
const {
  isCategoryEligible,
  sortMenuCategories
} = require("./menu-categories");
const {
  buildMenuComboPresentationMap
} = require("./menu-combos");
const {
  normalizePropertySlug
} = require("./tenant-request-context");

const STAFF_MENU_ITEM_JSON_SQL = `
  jsonb_build_object(
    'item_id', item.item_id,
    'item_type', item.item_type,
    'name', item.name,
    'description', item.description,
    'price', item.price,
    'image', item.image,
    'alt', item.alt,
    'badge', item.badge,
    'tag', item.tag,
    'category', item.category,
    'sort_order', item.sort_order
  )
`;

function createTenantStaffMenuError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function normalizeStaffMenuScope(scope = {}, requestedSlug = "") {
  const propertySlug = normalizePropertySlug(scope.propertySlug);
  const staffSlug = normalizePropertySlug(requestedSlug);
  if (propertySlug !== staffSlug) {
    throw createTenantStaffMenuError(
      "TENANT_STAFF_MENU_SCOPE_CONFLICT",
      "Staff hotel does not match canonical tenant request context"
    );
  }
  return {
    tenantId: scope.tenantId,
    propertyId: scope.propertyId,
    propertySlug
  };
}

function getPayloads(result) {
  return (Array.isArray(result?.rows) ? result.rows : [])
    .map((row) => row?.payload)
    .filter((row) => row && typeof row === "object");
}

function getSinglePayload(result, label) {
  const payloads = getPayloads(result);
  if (payloads.length > 1) {
    throw createTenantStaffMenuError(
      "TENANT_STAFF_MENU_DATA_CONFLICT",
      `Multiple canonical ${label} rows were returned`
    );
  }
  return payloads[0] || null;
}

async function fetchTenantStaffMenuBundle(
  inputScope,
  requestedSlug,
  options = {}
) {
  const scope = normalizeStaffMenuScope(inputScope, requestedSlug);
  const transactionRunner =
    options.transactionRunner || withTenantTransaction;

  const inTransaction = () => transactionRunner(
    { tenantId: scope.tenantId, propertyId: scope.propertyId },
    load, { readOnly: true }
  );
  if (options.transactionRunner || options.readFeatures?.hotelSlug !== scope.propertySlug) {
    return inTransaction();
  }
  return load(null);

  async function load(client) {
    const select = client ? client.query.bind(client)
      : sql => readStaffSnapshot(scope, scope.propertySlug, sql);
    const params = [
      scope.tenantId,
      scope.propertyId,
      scope.propertySlug
    ];
    // Only reuse the current authenticated request's scoped projection.
    let featureConfig = options.readFeatures;
    if (!featureConfig || featureConfig.hotelSlug !== scope.propertySlug) {
      const featureResult = await client.query(
        `SELECT to_jsonb(settings) AS payload
           FROM public.hotel_feature_settings AS settings
          WHERE settings.tenant_id = $1::uuid
            AND settings.property_id = $2::bigint
            AND settings.hotel_slug = $3
          LIMIT 2`,
        params
      );
      featureConfig = normalizeHotelFeatureConfig(
        getSinglePayload(featureResult, "hotel feature settings") || {},
        scope.propertySlug
      );
    }
    if (featureConfig.canUseFood !== true) {
      return {
        featureConfig,
        menuItems: [],
        categoryResult: {
          categories: [],
          source: "menu-categories"
        },
        comboPresentationMap: new Map()
      };
    }

    // Keep item and category ordering in their own subqueries. One read
    // gives a consistent menu snapshot, including when either list is empty.
    const {rows:[catalog]} = await select(
      `SELECT ARRAY(SELECT ${STAFF_MENU_ITEM_JSON_SQL}
         FROM public.menu_items AS item
        WHERE item.tenant_id = $1::uuid
          AND item.property_id = $2::bigint
          AND item.hotel_slug = $3
          AND item.is_available = true
          AND item.is_archived = false
        ORDER BY item.category ASC,
                 item.sort_order ASC,
                 item.item_id ASC) AS items,
              ARRAY(SELECT to_jsonb(category)
         FROM public.menu_categories AS category
        WHERE category.tenant_id = $1::uuid
          AND category.property_id = $2::bigint
          AND category.hotel_slug = $3
        ORDER BY category.display_order ASC,
                 category.name ASC,
                 category.id ASC) AS categories`,
      params
    );
    const menuItems = catalog.items;
    const categories = sortMenuCategories(catalog.categories)
      .filter(category => isCategoryEligible(category, "staff"));
    const comboItemIds = menuItems
      .filter(
        (item) =>
          String(item.item_type || "single").trim() === "combo"
      )
      .map((item) => String(item.item_id || "").trim())
      .filter(Boolean);

    let comboPresentationMap = new Map();
    if (comboItemIds.length) {
      // Combo metadata depends on the item IDs. Re-read the complete
      // catalog inside the original multi-query transaction in that case.
      if (!client) return inTransaction();
      const comboParams = [...params, comboItemIds];
      const comboChildrenResult = await client.query(
        `SELECT to_jsonb(combo_child) AS payload
           FROM public.menu_combo_items AS combo_child
          WHERE combo_child.tenant_id = $1::uuid
            AND combo_child.property_id = $2::bigint
            AND combo_child.hotel_slug = $3
            AND combo_child.combo_item_id::text = ANY($4::text[])
          ORDER BY combo_child.sort_order ASC, combo_child.id ASC`,
        comboParams
      );
      const comboChildren = getPayloads(comboChildrenResult);
      const comboSettingsResult = await client.query(
        `SELECT to_jsonb(combo_settings) AS payload
           FROM public.menu_combo_settings AS combo_settings
          WHERE combo_settings.tenant_id = $1::uuid
            AND combo_settings.property_id = $2::bigint
            AND combo_settings.hotel_slug = $3
            AND combo_settings.combo_item_id::text = ANY($4::text[])`,
        comboParams
      );
      const childItemIds = [
        ...new Set(
          comboChildren
            .map((row) =>
              String(row.child_item_id || "").trim()
            )
            .filter(Boolean)
        )
      ];
      let childMenuItems = [];
      if (childItemIds.length) {
        const childItemsResult = await client.query(
          `SELECT to_jsonb(item) AS payload
             FROM public.menu_items AS item
            WHERE item.tenant_id = $1::uuid
              AND item.property_id = $2::bigint
              AND item.hotel_slug = $3
              AND item.item_id::text = ANY($4::text[])`,
          [...params, childItemIds]
        );
        childMenuItems = getPayloads(childItemsResult);
      }
      comboPresentationMap = buildMenuComboPresentationMap({
        hotelSlug: scope.propertySlug,
        menuItems,
        comboChildRows: comboChildren,
        comboSettingsRows: getPayloads(comboSettingsResult),
        childMenuItems
      });
    }

    return {
      featureConfig,
      menuItems,
      categoryResult: {
        categories,
        source: "menu-categories"
      },
      comboPresentationMap
    };
  }
}

module.exports = {
  fetchTenantStaffMenuBundle,
  getPayloads,
  normalizeStaffMenuScope
};
