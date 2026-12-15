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

async function roomReportData(db, hotelSlug, fromDate, toDate, cap) {
  const [bookings, rooms, roomTypes] = await Promise.all([
    reportRows(options => {
      let query = db.from("room_bookings").select("*", options).eq("hotel_slug", hotelSlug)
        .order("check_in_date").order("id");
      if (fromDate) query = query.gt("check_out_date",fromDate);
      if (toDate) query = query.lt("check_in_date",toDate);
      return query;
    }, cap),
    reportRows(options => db.from("rooms").select("*",options).eq("hotel_slug",hotelSlug).order("id")),
    reportRows(options => db.from("room_types").select("*",options).eq("hotel_slug",hotelSlug).order("id"))
  ]);
  const ids = bookings.map(b => b.id).filter(Boolean);
  const payments = [];
  // Bound concurrency and URL length, and page even if one stay has many receipts.
  for (let start = 0; start < ids.length; start += 800) {
    const groups = [ids.slice(start,start+400), ids.slice(start+400,start+800)];
    const pages = await Promise.all(groups.filter(g => g.length).map(group =>
      reportRows(options => db.from("room_booking_payments").select("*",options)
        .eq("hotel_slug",hotelSlug).in("booking_id",group).order("id"))));
    for (const page of pages) payments.push(...page);
  }
  return { bookings, rooms, roomTypes, payments, truncated:bookings.length >= cap };
}

module.exports = { reportRows, roomReportData };
