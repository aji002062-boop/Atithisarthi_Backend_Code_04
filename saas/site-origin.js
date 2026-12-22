"use strict";
const {strictHostname} = require("./domain-verification-probe");

function isGuestHostname(host) {
  return strictHostname(host) && !/^(?:(?:www|admin|api|app|saas)\.)?servehotels\.xyz$/.test(host);
}

// A customer hostname is never a trusted origin for staff or admin sessions.
// No positive cache: withdrawal and expiry must work across all replicas.
function guestOriginHost(req) {
  const origin = req.headers?.origin;
  const payment = (["GET","OPTIONS"].includes(req.method) && req.path==="/api/payments/readiness") ||
    (["POST","OPTIONS"].includes(req.method) && /^\/api\/payments\/(?:init|verify|reconcile|fail)$/.test(req.path));
  const correction=req.method==="PATCH" && /^\/api\/public\/qr\/submissions\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(req.path);
  if ((!correction && !["GET","POST","OPTIONS","HEAD"].includes(req.method)) || !origin ||
    !(payment || /^\/api\/(?:tenant\/resolve|public\/(?:hotel|gallery|menu|testimonials|popup-notification|rooms|qr|assistant)|orders|order-tracking|inquiries|contact-submissions|reservations|testimonials)(?:\/|$)/.test(req.path))) return "";
  const host = origin.slice(8);
  return origin==="https://"+host && isGuestHostname(host) ? host : "";
}

function matchesRelease(row,host) {
  return !!host && row?.primary_domain?.toLowerCase()===host && row.is_active===true &&
    (row.sh_guest_release==="on" || row.sh_guest_release==="cash");
}

function guestOrdering(settings, release, checkout) {
  if (release==="legacy") return checkout===false ? {...settings,secureOnlinePaymentEnabled:false} : settings;
  return {...settings, customerOrderingEnabled:release==="cash" && settings?.customerOrderingEnabled===true,
    cashOnDeliveryEnabled:release==="cash" && settings?.cashOnDeliveryEnabled===true,
    manualUpiPaymentEnabled:false, secureOnlinePaymentEnabled:release==="cash" && checkout===true &&
      settings?.customerOrderingEnabled===true && settings?.secureOnlinePaymentEnabled===true, whatsappOrderingEnabled:false};
}
module.exports={isGuestHostname,guestOriginHost,matchesRelease,guestOrdering};
