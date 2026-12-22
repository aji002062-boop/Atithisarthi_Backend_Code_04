"use strict";

// PostgREST may return fewer rows than the requested limit. Continue until an
// exact count from this request is satisfied, or the configured report cap.
// The caller supplies a deterministic ordering including a unique tie-breaker.
async function reportRows(query, cap = Infinity) {
  const rows = [];
  let count = Infinity;
  while (rows.length < Math.min(cap, count)) {
    const from = rows.length;
    const size = Math.min(500, cap - from);
    const result = await query(from === 0 ? { count:"exact" } : {})
      .range(from, from + size - 1);
    if (result.error) throw result.error;
    const page = result.data || [];
    if (from === 0 && Number.isSafeInteger(result.count)) count = result.count;
    if (!page.length) {
      if (Number.isFinite(count) && from < count) throw new Error("Report data changed. Refresh the report.");
      break;
    }
    rows.push(...page);
    if (!Number.isFinite(count) && page.length < size) break;
  }
  return rows;
}

// Legacy checkouts copied the whole room total into advance_paid. Project
// their original split without changing any stored booking or ledger entry.
async function reconcileCheckoutAdvances(db, hotelSlug, bookings) {
  const closed = bookings.filter(b => b.booking_status === "checked_out" && Number(b.advance_paid) > 0);
  for (let i = 0; i < closed.length; i += 400) {
    const group = closed.slice(i, i + 400);
    const receipts = await reportRows(options => db.from("room_checkout_receipts")
      .select("id,booking_id,room_amount", options).eq("hotel_slug", hotelSlug)
      .in("booking_id", group.map(b => b.id)).order("id"));
    applyCheckoutAdvances(group, receipts);
  }
}

// Embedded receipts can be either a to-one object or an ordered array.
// Use the same reconciliation for the compact list and historical reports.
function applyCheckoutAdvances(group, receipts) {
  const byBooking = new Map(receipts.map(r => [String(r.booking_id), r]));
  for (const booking of group) {
    if (booking.booking_status !== "checked_out" || !(Number(booking.advance_paid) > 0)) continue;
    const receipt = byBooking.get(String(booking.id));
    if (receipt?.room_amount == null) continue;
    const prior = Math.round((Number(booking.total_amount) - Number(receipt.room_amount)) * 100) / 100;
    if (Number.isFinite(prior) && prior >= 0) booking.advance_paid = Math.min(prior, Number(booking.advance_paid));
  }
}

function reconcileEmbeddedAdvances(bookings) {
  for (const booking of bookings) {
    const embedded = booking.checkout_amounts;
    delete booking.checkout_amounts;
    if (embedded) applyCheckoutAdvances([booking], Array.isArray(embedded) ? embedded : [embedded]);
  }
}

async function roomReportData(db, hotelSlug, fromDate, toDate, cap, registers = false) {
  const [bookings, rooms, roomTypes, openingDepartures] = await Promise.all([
    reportRows(options => {
      let query = db.from("room_bookings").select("*", options).eq("hotel_slug", hotelSlug)
        .order("check_in_date").order("id");
      if (fromDate) query = query.gt("check_out_date",fromDate);
      if (toDate) query = query.lt("check_in_date",toDate);
      return query;
    }, cap),
    reportRows(options => db.from("rooms").select("*",options).eq("hotel_slug",hotelSlug).order("id")),
    reportRows(options => db.from("room_types").select("*",options).eq("hotel_slug",hotelSlug).order("id")),
    registers && fromDate ? reportRows(options => db.from("room_bookings")
      .select("id,room_id,guest_name,guest_phone,check_in_date,check_out_date,total_nights,booking_status,payment_status",options)
      .eq("hotel_slug",hotelSlug).eq("check_out_date",fromDate).order("id"),cap) : []
  ]);
  await reconcileCheckoutAdvances(db, hotelSlug, bookings);
  const ids = bookings.map(b => b.id).filter(Boolean);
  const payments = [], refunds = [];
  // Bound concurrency and URL length, and page even if one stay has many receipts.
  for (let start = 0; start < ids.length; start += 800) {
    const groups = [ids.slice(start,start+400), ids.slice(start+400,start+800)];
    const batches=groups.filter(g=>g.length);
    const [pages,credits] = await Promise.all([Promise.all(batches.map(group =>
      reportRows(options => db.from("room_booking_payments").select("*",options)
        .eq("hotel_slug",hotelSlug).in("booking_id",group).order("id")))),
      registers ? Promise.all(batches.map(group=>reportRows(options=>db.from("room_booking_refunds")
        .select("id,booking_id,amount",options).eq("hotel_slug",hotelSlug).eq("status","completed")
        .in("booking_id",group).order("id")))) : []]);
    for (const page of credits) refunds.push(...page);
    for (const page of pages) payments.push(...page);
  }
  return { bookings, rooms, roomTypes, payments, refunds, openingDepartures, truncated:bookings.length >= cap || openingDepartures.length >= cap };
}

module.exports = { reportRows, roomReportData, reconcileCheckoutAdvances, reconcileEmbeddedAdvances };
