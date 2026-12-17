"use strict";

const ACTIVE_BLOCKING_BOOKING_STATUSES = ["pending", "confirmed", "checked_in"];
const ROOM_STATUSES_BLOCKING_BOOKING = ["maintenance", "inactive"];
const ROOM_BOOKING_CONFLICT_CODE = "ROOM_ALREADY_BOOKED";
const ROOM_BOOKING_CONFLICT_MESSAGE =
  "This room is already booked for selected dates. Please choose another room or date.";

function applyActiveBookingOverlapFilter(query, { checkInDate, checkOutDate } = {}) {
  return query
    .in("booking_status", ACTIVE_BLOCKING_BOOKING_STATUSES)
    .lt("check_in_date", checkOutDate)
    .gt("check_out_date", checkInDate);
}

function isRoomBookingOverlapError(error) {
  const code = String(error?.code || "").trim().toUpperCase();
  const details = `${error?.message || ""} ${error?.details || ""} ${error?.hint || ""}`
    .trim()
    .toLowerCase();

  return (
    code === "23P01" ||
    details.includes("room_bookings_no_active_overlap") ||
    details.includes("conflicting key value violates exclusion constraint")
  );
}

function isMissingMaintenanceSchemaError(error) {
  const code = String(error?.code || "").trim().toUpperCase();
  const details = `${error?.message || ""} ${error?.details || ""}`.toLowerCase();
  return ["42P01", "42703", "PGRST204", "PGRST205"].includes(code) &&
    details.includes("room_maintenance");
}

async function fetchMaintenanceBlockedRoomIds({
  supabaseClient,
  hotelSlug,
  roomIds = [],
  allHotelRooms = false,
  checkInDate,
  checkOutDate
}) {
  if (!supabaseClient || !hotelSlug || (!allHotelRooms && !roomIds.length) || !checkInDate || !checkOutDate) {
    return new Set();
  }

  const startAt = `${checkInDate}T00:00:00.000Z`;
  const endAt = `${checkOutDate}T00:00:00.000Z`;
  let query = supabaseClient
    .from("room_maintenance")
    .select("room_id")
    .eq("hotel_slug", hotelSlug);
  if (!allHotelRooms) query = query.in("room_id", roomIds);
  const {data, error} = await query.in("status", ["open", "in_progress"])
    .lt("start_at", endAt)
    .or(`end_at.is.null,end_at.gt.${startAt}`);

  // The foundation migration remains backward-compatible before the optional
  // professional operations migration is applied.
  if (error && isMissingMaintenanceSchemaError(error)) return new Set();
  if (error) throw error;
  return new Set((data || []).map((record) => String(record.room_id)));
}

// Read one consistent inventory, overlap and maintenance snapshot. Stay
// endpoints remain exclusive and maintenance follows the UTC day boundary.
async function readRoomOperations(scope, hotelSlug, checkInDate, checkOutDate) {
  const {readStaffSnapshot} = require("./tenant-database");
  const {rows:[board]} = await readStaffSnapshot(scope, hotelSlug, `
    SELECT ARRAY(
      SELECT to_jsonb(r) FROM public.rooms r
      WHERE tenant_id = $1::uuid AND property_id = $2::bigint AND hotel_slug = $3
      ORDER BY room_number ASC
    ) AS rooms, ARRAY(
      SELECT to_jsonb(b) FROM (
        SELECT id,room_id,guest_name,check_in_date,check_out_date,booking_status,
               payment_status,booking_source,created_at,updated_at
        FROM public.room_bookings
        WHERE tenant_id = $1::uuid AND property_id = $2::bigint AND hotel_slug = $3
          AND room_id IS NOT NULL AND booking_status::text = ANY($6::text[])
          AND check_in_date < $5::date AND check_out_date > $4::date
        ORDER BY check_in_date ASC
      ) b
    ) AS bookings, ARRAY(
      SELECT room_id::text FROM public.room_maintenance
      WHERE tenant_id = $1::uuid AND property_id = $2::bigint AND hotel_slug = $3
        AND status IN ('open','in_progress')
        AND start_at < ($5::date::timestamp AT TIME ZONE 'UTC')
        AND (end_at IS NULL OR end_at > ($4::date::timestamp AT TIME ZONE 'UTC'))
    ) AS blocked`, [checkInDate,checkOutDate,ACTIVE_BLOCKING_BOOKING_STATUSES]);
  return { rooms: board.rooms, blockingBookings: board.bookings,
    maintenanceBlockedRoomIds: new Set(board.blocked) };
}

module.exports = {
  readRoomOperations,
  ACTIVE_BLOCKING_BOOKING_STATUSES,
  ROOM_STATUSES_BLOCKING_BOOKING,
  ROOM_BOOKING_CONFLICT_CODE,
  ROOM_BOOKING_CONFLICT_MESSAGE,
  applyActiveBookingOverlapFilter,
  fetchMaintenanceBlockedRoomIds,
  isRoomBookingOverlapError
};
