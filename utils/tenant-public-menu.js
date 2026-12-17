"use strict";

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
  normalizeScope,
  readPublicRows,
  getSinglePayload
} = require("./tenant-public-hotel");

const PUBLIC_MENU_ITEM_JSON_SQL = `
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

function getPayloads(result) {
  return (Array.isArray(result?.rows) ? result.rows : [])
    .map((row) => row?.payload)
    .filter((row) => row && typeof row === "object");
}

async function fetchTenantPublicMenuFeature(
  inputScope,
  requestedSlug,
  options = {}
) {
  const scope = normalizeScope(inputScope, requestedSlug);
  const [result] = await readPublicRows(scope, [`SELECT to_jsonb(settings) AS payload
           FROM public.hotel_feature_settings AS settings
          WHERE settings.tenant_id = $1::uuid
            AND settings.property_id = $2::bigint
            AND settings.hotel_slug = $3
          LIMIT 2`], options);
  return normalizeHotelFeatureConfig(
    getSinglePayload(result, "hotel feature settings") || {}, scope.propertySlug
  );
}

async function fetchTenantPublicMenuData(inputScope, requestedSlug, options = {}) {
  const scope = normalizeScope(inputScope, requestedSlug);
  const [menuResult, categoriesResult] = await readPublicRows(scope, [
    `SELECT ${PUBLIC_MENU_ITEM_JSON_SQL} AS payload
           FROM public.menu_items AS item
          WHERE item.tenant_id = $1::uuid
            AND item.property_id = $2::bigint
            AND item.hotel_slug = $3
            AND item.is_available = true
            AND item.is_archived = false
          ORDER BY item.category ASC,
                   item.sort_order ASC,
                   item.item_id ASC`,
    `SELECT to_jsonb(category) AS payload
           FROM public.menu_categories AS category
          WHERE category.tenant_id = $1::uuid
            AND category.property_id = $2::bigint
            AND category.hotel_slug = $3
          ORDER BY category.display_order ASC,
                   category.name ASC,
                   category.id ASC`
  ], options);
  const menuItems = getPayloads(menuResult);
  const categories = sortMenuCategories(
    getPayloads(categoriesResult)
  ).filter((category) => isCategoryEligible(category, "website"));
  const comboItemIds = menuItems
    .filter((item) => String(item.item_type || "single").trim() === "combo")
    .map((item) => String(item.item_id || "").trim())
    .filter(Boolean);

  let comboPresentationMap = new Map();
  if (comboItemIds.length) {
    // Resolve all three dependencies in one read-only snapshot. Derive
    // IDs from current rows in the canonical scope, never from URL data.
    const combos = `SELECT btrim(m.item_id::text) FROM public.menu_items m
      WHERE m.tenant_id = $1::uuid AND m.property_id = $2::bigint AND m.hotel_slug = $3
        AND m.is_available AND NOT m.is_archived AND btrim(m.item_type::text) = 'combo'`;
    const links = `FROM public.menu_combo_items c
      WHERE c.tenant_id = $1::uuid AND c.property_id = $2::bigint AND c.hotel_slug = $3
        AND c.combo_item_id::text IN (${combos})`;
    const [children, settings, items] = await readPublicRows(scope, [
      `SELECT to_jsonb(c) AS payload ${links} ORDER BY c.sort_order, c.id`,
      `SELECT to_jsonb(s) AS payload FROM public.menu_combo_settings s
        WHERE s.tenant_id = $1::uuid AND s.property_id = $2::bigint AND s.hotel_slug = $3
          AND s.combo_item_id::text IN (${combos})`,
      `SELECT to_jsonb(i) AS payload FROM public.menu_items i
        WHERE i.tenant_id = $1::uuid AND i.property_id = $2::bigint AND i.hotel_slug = $3
          AND i.item_id::text IN (SELECT btrim(c.child_item_id::text) ${links})`
    ], options);
    comboPresentationMap = buildMenuComboPresentationMap({
      hotelSlug:scope.propertySlug, menuItems,
      comboChildRows:getPayloads(children),
      comboSettingsRows:getPayloads(settings),
      childMenuItems:getPayloads(items)
    });
  }
  return {menuItems, categoryResult:{categories, source:"menu-categories"}, comboPresentationMap};
}

module.exports = {
  fetchTenantPublicMenuData,
  fetchTenantPublicMenuFeature,
  getPayloads
};
