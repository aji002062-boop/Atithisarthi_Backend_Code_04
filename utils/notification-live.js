"use strict";

const {
  isNotificationCardAllowed,
  resolveNotificationCardKey
} = require("./notification-card-map");

const subscribers = new Set();

function writeEvent(response, eventName, payload) {
  if (response.writableEnded || response.destroyed) return;
  response.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
}

function buildPublicEvent(notificationEvent = {}) {
  const cardKey = resolveNotificationCardKey(notificationEvent);
  return {
    eventId: String(notificationEvent.id || ""),
    eventType: String(notificationEvent.event_type || ""),
    hotelScope: String(notificationEvent.hotel_slug || ""),
    resourceReference: String(notificationEvent.source_id || ""),
    source: String(notificationEvent.source_type || ""),
    status: String(notificationEvent.status || "pending"),
    version: String(notificationEvent.id || ""),
    cardKey,
    createdAt: notificationEvent.created_at || new Date().toISOString()
  };
}

function subscribeToNotificationEvents({ request, response, context }) {
  const subscriber = { response, context };
  subscribers.add(subscriber);
  const heartbeat = setInterval(() => {
    if (!response.writableEnded && !response.destroyed) response.write(": heartbeat\n\n");
  }, 25000);
  const cleanup = () => {
    clearInterval(heartbeat);
    subscribers.delete(subscriber);
  };
  request.once("close", cleanup);
  writeEvent(response, "ready", { connectedAt: new Date().toISOString() });
  return cleanup;
}

function publishNotificationEvent(notificationEvent = {}) {
  return deliver(buildPublicEvent(notificationEvent));
}

// Normal subscribers receive invalidations only. The order ID is internal
// until a kitchen subscriber completes a fresh, scoped KDS read.
function publishOrderChange(hotelScope, orderId, projection) {
  return deliver({ eventId: require("node:crypto").randomUUID(), hotelScope,
    cardKey: "staff-orders", eventType: "order_changed" }, orderId, projection);
}

// A successful write only invalidates a permitted list. Each viewer fetches
// that list through the normal authenticated API with its current filters.
const workspaceWrites = [
  ["support", /^\/support-requests\/[^/]+\/status$/],
  ["reservations", /^\/reservations\/[^/]+\/status$/],
  ["contacts", /^\/contact-submissions\/[^/]+\/status$/],
  ["inquiries", /^\/inquiries\/[^/]+\/status$/],
  ["testimonials", /^\/testimonials\/[^/]+\/approval$/],
  ["website-room-bookings", /^\/room-booking\/bookings(?:\/[^/]+\/(?:status|combined-checkout|payments|refunds))?$/],
  ["website-room-bookings", /^\/room-management\/(?:rooms|maintenance|housekeeping|bookings)(?:\/.*)?$/],
  ["staff-orders", /^\/catalogue\/(?:items|categories|combos)(?:\/.*)?$/, "menu_changed"],
  ["staff-orders", /^\/ordering-settings\/payment-methods$/, "menu_changed"],
  ["staff-orders", /^\/cashier\/receipt\/[^/]+\/correct$/, "order_changed"]
];

function broadcastStaffWrites(req, res, next) {
  if (!["POST","PATCH","PUT","DELETE"].includes(req.method)) return next();
  const path = req.path.replace(/\/$/, "");
  const match = workspaceWrites.find(([,pattern]) => pattern.test(path));
  if (match) {
    const [cardKey, , eventType = "record_changed"] = match;
    res.once("finish", () => {
      if (res.statusCode < 200 || res.statusCode >= 300 || !req.staffHotelSlug) return;
      try {
        deliver({eventId:require("node:crypto").randomUUID(), hotelScope:req.staffHotelSlug, cardKey, eventType});
      } catch {
        // The transaction is already committed. The next snapshot covers a missed hint.
      }
    });
  }
  next();
}

function publishQrChange(hotelScope, result) {
  if (!result?.ok || result.duplicate || !hotelScope) return;
  try {
    deliver({eventId:require("node:crypto").randomUUID(), hotelScope,
      cardKey:"qr-orders", eventType:"order_changed"});
  } catch {
    // Never report a failed checkout after the database has committed.
  }
}

function deliver(event, orderId, projection) {
  if (!event.eventId || !event.hotelScope || !event.cardKey) return 0;
  let delivered = 0;
  // Reserve the first available database connections for the kitchen's
  // fresh permission and session checks before ordinary dashboard events.
  const targets = orderId ? Array.from(subscribers).sort((a,b) =>
    Number(!!b.context?.readKitchenChange) - Number(!!a.context?.readKitchenChange)) : subscribers;
  targets.forEach((subscriber) => {
    if (
      subscriber.context?.hotelSlug !== event.hotelScope ||
      !isNotificationCardAllowed(event.cardKey, subscriber.context)
    ) {
      return;
    }
    if (subscriber.context.stillAuthorized) {
      const close = () => {
        if (subscribers.has(subscriber)) subscriber.response.end();
      };
      const read = subscriber.context.readKitchenChange;
      // One closure per delivery. No access result survives an event or
      // crosses subscribers. Missing projections take the normal fresh check.
      let access;
      const change = orderId && read
        ? (async () => read(orderId, projection, value => { access = value; }))().catch(() => null)
        : Promise.resolve(null);
      change.then(async kitchen => {
        const current = await subscriber.context.stillAuthorized(access);
        if (!current) return close();
        if (!subscribers.has(subscriber)) return;
        const payload = kitchen && kitchen.orderId === String(orderId) ? {...event,kitchen} : event;
        writeEvent(subscriber.response, "notification", payload);
      }).catch(close);
    } else {
      writeEvent(subscriber.response, "notification", event);
    }
    delivered += 1;
  });
  return delivered;
}

module.exports = {
  broadcastStaffWrites,
  publishQrChange,
  buildPublicEvent,
  publishOrderChange,
  publishNotificationEvent,
  subscribeToNotificationEvents
};
