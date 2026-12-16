"use strict";
const { hasDeskRight } = require("../utils/staff-jobs");

// Room-only properties cannot enable combined billing. Reuse the atomic finalizer
// only when neither the property nor the current contract has a food module.
function roomOnlyEligible(features, plan) {
  return plan?.allowed === true && plan.managed === true && plan.commercialActive === true &&
    plan.capabilities?.pms === true && plan.capabilities?.pos === false &&
    features?.enableRoomModule === true && features.enableFoodModule === false &&
    features.enableRoomService === false && features.enableCombinedBilling === false;
}

function checkInIssue(features, plan, settlementEnabled) {
  if (!plan?.managed) return null;
  if (!features?.enableRoomBooking) return "Enable Room Booking in Private operations before check-in.";
  if (!settlementEnabled) return "Room checkout is unavailable. Contact the platform administrator before check-in.";
  if (roomOnlyEligible(features, plan)) return null;
  if (plan.capabilities?.pos !== true || !features.enableRoomService || !features.enableCombinedBilling) {
    return "Review the plan and enable Room Service and Combined Billing in Private operations before check-in.";
  }
  return null;
}

function createCheckoutGuard(combinedGuard, atomicEnabled) {
  return async function requireCheckoutAccess(req, res, next) {
    const delegated = req.staffTask === "roomCheckout" && hasDeskRight(req, "roomCheckout");
    const atomic = atomicEnabled();
    if (delegated && !atomic) {
      return res.status(403).json({success:false, code:"ATOMIC_ROOM_CHECKOUT_REQUIRED"});
    }
    if (!atomic || (req.staffRole !== "owner" && !delegated) ||
        !roomOnlyEligible(req.hotelFeatureConfig, req.staffPlan)) {
      return combinedGuard(req, res, next);
    }
    try {
      const bookingId = String(req.params.id || "");
      if (!/^[1-9][0-9]*$/.test(bookingId) || req.staffHotelSlug !== req.hotelFeatureConfig.hotelSlug ||
          !req.staffHotelSlug || !req.tenantMutationDatabase) {
        return res.status(403).json({ success: false, code: "ROOM_CHECKOUT_SCOPE_REQUIRED" });
      }
      const {data, error} = await req.tenantMutationDatabase.from("orders").select("id")
        .eq("hotel_slug", req.staffHotelSlug).eq("room_booking_id", bookingId).limit(1);
      if (error || !Array.isArray(data)) throw error || new Error("Order check failed");
      if (data.length) {
        return res.status(409).json({success:false,code:"FOOD_ORDER_REQUIRES_COMBINED_BILLING",
          message:"A linked order requires combined billing."});
      }
      return next();
    } catch (error) {
      return res.status(503).json({success:false,code:"ROOM_CHECKOUT_ORDER_CHECK_FAILED",
        message:"Unable to verify linked orders. Retry later."});
    }
  };
}

module.exports = { roomOnlyEligible, createCheckoutGuard, checkInIssue };
