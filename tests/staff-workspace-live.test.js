"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { subscribeToNotificationEvents, broadcastStaffWrites, publishQrChange } = require("../utils/notification-live");

function listen(t, extra = {}) {
  const events = [];
  const stop = subscribeToNotificationEvents({
    request: new EventEmitter(),
    response: { end() {}, write(message) {
      if (message.startsWith("event: notification")) events.push(JSON.parse(message.split("data: ")[1]));
    } },
    context: {
      hotelSlug: "sample", isManager: true, rights: ["orders", "support", "rooms", "reservations", "contacts", "inquiries", "testimonials"],
      canUseFood: true, canUseRooms: true, canUseWebsite: true, ...extra
    }
  });
  t.after(stop);
  return events;
}

function finish(path, statusCode = 200, method = "PATCH", hotelSlug = "sample") {
  const req = { path, method };
  const res = new EventEmitter();
  res.statusCode = statusCode;
  let next = 0;
  broadcastStaffWrites(req, res, () => { next++; req.staffHotelSlug = hotelSlug; });
  assert.equal(next, 1);
  res.emit("finish");
  res.emit("finish");
}

test("only committed staff changes invalidate authorized lists within the same hotel", t => {
  const all = listen(t);
  const other = listen(t, { hotelSlug: "another" });
  const staff = listen(t, { rights: ["support"], isManager: false });
  finish("/support-requests/1/status", 403);
  finish("/support-requests/2/status", 200, "GET");
  finish("/support-requests/3/status", 200, "POST", null);
  finish("/owner/security");
  finish("/menu");
  assert.equal(all.length, 0);
  const cases = [
    ["/support-requests/23/status", "support"], ["/reservations/1/status", "reservations"],
    ["/contact-submissions/3/status", "contacts"], ["/inquiries/2/status", "inquiries"],
    ["/testimonials/2/approval", "testimonials"], ["/room-booking/bookings/1/status", "website-room-bookings"],
    ["/room-management/rooms/4", "website-room-bookings"], ["/catalogue/items/7", "staff-orders"],
    ["/cashier/receipt/77/correct", "staff-orders"]
  ];
  cases.forEach(([path]) => finish(path));
  assert.deepEqual(all.map(e => e.cardKey), cases.map(([,card]) => card));
  assert.deepEqual(staff.map(e => e.cardKey), ["support"]);
  assert.equal(other.length, 0);
  assert.equal(all.at(-2).eventType, "menu_changed");
  assert.equal(all.at(-1).eventType, "order_changed");
  all.forEach(e => assert.deepEqual(Object.keys(e).sort(), ["cardKey","eventId","eventType","hotelScope"]));
});

test("QR changes skip duplicates, failed transactions, disabled QR and expired sessions", async t => {
  const orders = listen(t, { stillAuthorized: async () => true });
  const expired = listen(t, { stillAuthorized: async () => false });
  const disabled = listen(t, { canUseQr: false });
  publishQrChange("sample", { ok:false });
  publishQrChange("sample", { ok:true, duplicate:true });
  publishQrChange("sample", { ok:true, submission:{ id:123 } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(orders.length, 1);
  assert.equal(orders[0].cardKey, "qr-orders");
  assert.equal(orders[0].eventType, "order_changed");
  assert.equal(expired.length + disabled.length, 0);
});
