"use strict";
const {strictHostname} = require("./domain-verification-probe");

function isGuestHostname(host) {
  return strictHostname(host) && !/^(?:(?:www|admin|api|app|saas)\.)?servehotels\.xyz$/.test(host);
}

// A customer hostname is never a trusted origin for staff or admin sessions.
// No positive cache: withdrawal and expiry must work across all replicas.
function guestOriginHost(req) {
  const origin = req.headers?.origin;
  if (!["GET","POST","OPTIONS","HEAD"].includes(req.method) || !origin ||
    !/^\/api\/(?:tenant\/resolve|public\/(?:hotel|gallery|menu|testimonials|popup-notification|rooms|qr|assistant)|orders|order-tracking|inquiries|contact-submissions|reservations|testimonials)(?:\/|$)/.test(req.path)) return "";
  const host = origin.slice(8);
  return origin==="https://"+host && isGuestHostname(host) ? host : "";
}

function matchesRelease(row,host) {
  return !!host && row?.primary_domain?.toLowerCase()===host && row.is_active===true &&
    (row.sh_guest_release==="on" || row.sh_guest_release==="cash");
}

function guestOrdering(settings, release) {
  if (release==="legacy") return settings;
  return {...settings, customerOrderingEnabled:release==="cash" && settings?.customerOrderingEnabled===true,
    cashOnDeliveryEnabled:release==="cash" && settings?.cashOnDeliveryEnabled===true,
    manualUpiPaymentEnabled:false, secureOnlinePaymentEnabled:false, whatsappOrderingEnabled:false};
}
module.exports={isGuestHostname,guestOriginHost,matchesRelease,guestOrdering};
