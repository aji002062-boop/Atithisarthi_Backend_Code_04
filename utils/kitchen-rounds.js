"use strict";

// Secure QR submits the same lines to the full bill and the new round.
// Match by server-issued submission, never by dish name or menu ID.
function kitchenRounds(order) {
  const rounds = Array.isArray(order._orderRounds) ? order._orderRounds : [];
  const items = Array.isArray(order.items) ? order.items : [];
  if (!rounds.length) return { items, rounds };
  const sequences = new Map();
  for (const round of rounds) {
    const seq = Number(round.sequence_number || round.sequence);
    if (!(seq > 1)) continue;
    for (const item of Array.isArray(round.items) ? round.items : []) {
      if (item?.qrSubmissionReference) sequences.set(item.qrSubmissionReference, seq);
    }
  }
  return {
    items: sequences.size ? items.map(item => {
      const seq = sequences.get(item?.qrSubmissionReference);
      return seq ? { ...item, orderRoundSequence: seq } : item;
    }) : items,
    // A served original can still have live additions. Only a whole-order
    // cancellation supersedes all rounds. Keep stored tickets intact.
    rounds: order.status === "cancelled"
      ? rounds.map(round => ({ ...round, status: "cancelled" })) : rounds
  };
}

// The scoped history query already joins rounds. For the legacy batch
// lookup, QR submissions have a reference instead of a POS sequence.
function needsRoundLookup(order) {
  return order.order_type === "dine-in" && Array.isArray(order.items) &&
    order.items.some(item => item?.orderRoundSequence || item?.qrSubmissionReference);
}

module.exports = { kitchenRounds, needsRoundLookup };
