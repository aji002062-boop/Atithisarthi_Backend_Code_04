const express = require("express");
const { supabase } = require("../utils/supabase");
const {
  extractConfiguredSubdomainLabel,
  isTrustedConfiguredSubdomainHost,
  parseConfiguredTenantHostAliases
} = require("../utils/public-hotel-access");
const { normalizeTenantResolveHost } = require("../utils/public-identity-cache");

const router = express.Router();

const PUBLIC_TENANT_FIELDS = [
  "slug",
  "name",
  "primary_domain",
  "subdomain",
  "is_active",
  "sh_guest_release"
].join(",");

/*
  GET /api/tenant/resolve?host=example.com
  Returns hotel record matching:
  - primary_domain
  - or subdomain
*/
router.get("/resolve", async (req, res) => {
  // Canonical routing must reach the database after suspension/reassignment.
  // CDN/browser SWR and per-replica identity TTLs cannot act as authority.
  res.set("Cache-Control", "no-store");
  try {
    const host = normalizeTenantResolveHost(req.query.host);

    if (!host) {
      return res.status(400).json({
        success: false,
        message: "A valid DNS hostname is required"
      });
    }

    const normalizedHost = host;

    // First try exact primary domain match
    let { data, error } = await supabase
      .from("hotels")
      .select(PUBLIC_TENANT_FIELDS)
      .ilike("primary_domain", normalizedHost)
      .eq("is_active", true)
      .maybeSingle();
    if (error) throw error;
    // Exact deployment-host aliases support safe preview/staging hostnames
    // without replacing a hotel's real primary domain or enabling ?hotel=.
    if (!data) {
      const aliasedHotelSlug = parseConfiguredTenantHostAliases().find(
        entry => entry.hostname === normalizedHost
      )?.hotelSlug;

      if (aliasedHotelSlug) {
        const aliasResult = await supabase
          .from("hotels")
          .select(PUBLIC_TENANT_FIELDS)
          .eq("slug", aliasedHotelSlug)
          .eq("is_active", true)
          .maybeSingle();

        if (aliasResult.error) throw aliasResult.error;
        data = aliasResult.data;
      }
    }
    // If not found, try subdomain match against first hostname label
    if (!data) {
      const subdomainPart =
        isTrustedConfiguredSubdomainHost(normalizedHost)
          ? extractConfiguredSubdomainLabel(normalizedHost)
          : "";

      if (subdomainPart) {
        const subdomainResult = await supabase
          .from("hotels")
          .select(PUBLIC_TENANT_FIELDS)
          .eq("subdomain", subdomainPart)
          .eq("is_active", true)
          .maybeSingle();

        if (subdomainResult.error) throw subdomainResult.error;
        data = subdomainResult.data;
      }
    }

    if (!data || (data.sh_guest_release!=="legacy" && !require("../saas/site-origin").matchesRelease(data,normalizedHost))) {
      return res.status(404).json({
        success: false,
        message: "No hotel found for this host"
      });
    }

    const payload = {
      success: true,
      hotel: Object.fromEntries(Object.entries(data).filter(([key])=>key!=="sh_guest_release"))
    };

    res.json(payload);
  } catch (error) {
    console.error("Tenant resolve error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to resolve tenant"
    });
  }
});

module.exports = router;
