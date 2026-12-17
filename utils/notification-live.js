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
  buildPublicEvent,
  publishOrderChange,
  publishNotificationEvent,
  subscribeToNotificationEvents
};
