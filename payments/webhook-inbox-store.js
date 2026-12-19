"use strict";

class WebhookInboxStore {
  constructor(supabaseClient) { this.db = supabaseClient; }

  // RLS hides rows until the completion trigger attaches the payment intent.
  // Use only the server's scoped gateway RPC result, never HTTP parameters.
  // A HEAD count avoids transferring raw event data into the review.
  async countUnlinked(gateway) {
    if (!gateway?.gateway_account_id || !gateway.merchant_ref) return 0;
    const {count,error}=await this.db.from("payment_webhook_inbox")
      .select("id",{head:true,count:"exact"})
      .eq("provider","razorpay").eq("gateway_account_id",gateway.gateway_account_id)
      .eq("merchant_ref",gateway.merchant_ref)
      .is("tenant_id",null).is("property_id",null).is("payment_intent_id",null)
      .in("status",["RECEIVED","PROCESSING","FAILED","DEAD_LETTER"]);
    if(error || !Number.isSafeInteger(count))throw new Error("Webhook review unavailable");
    return count;
  }

  async enqueue(event) {
    const row = {
      provider: event.provider, merchant_ref: event.merchantRef,
      gateway_account_id: event.gatewayAccountId || null,
      webhook_secret_ref: event.webhookSecretRef || null,
      provider_event_id: event.providerEventId, payload_digest: event.payloadDigest,
      event_type: event.eventType, payload: event.payload, status: "RECEIVED"
    };
    if (event.gatewayAccountId && (!event.tenantId || !Number.isSafeInteger(event.propertyId) ||
        event.propertyId <= 0 || !event.webhookSecretRef)) {
      throw Object.assign(new Error("Property webhook scope missing"), { code: "PROPERTY_WEBHOOK_SCOPE_REQUIRED" });
    }
    const result = event.gatewayAccountId
      ? await this.db.rpc("enqueue_property_payment_webhook", {
          p_tenant_id: event.tenantId, p_property_id: event.propertyId, p_event: row
        })
      : await this.db.from("payment_webhook_inbox").insert([row]).select("*").single();
    if (!result.error) return { event: result.data, duplicate: false };
    if (String(result.error.code) !== "23505") throw result.error;
    const lookup = this.db.from("payment_webhook_inbox").select("id,status,payload_digest")
      .eq("provider", event.provider).eq("merchant_ref", event.merchantRef)
      .eq("provider_event_id", event.providerEventId);
    const existing = await (event.gatewayAccountId
      ? lookup.eq("gateway_account_id", event.gatewayAccountId)
      : lookup.is("gateway_account_id", null)).maybeSingle();
    if (existing.error) throw existing.error;
    if (!existing.data) throw result.error;
    if (existing.data.payload_digest !== event.payloadDigest) {
      const error = new Error("WEBHOOK_EVENT_PAYLOAD_CONFLICT");
      error.code = "WEBHOOK_EVENT_PAYLOAD_CONFLICT";
      throw error;
    }
    return { event: existing.data, duplicate: true };
  }

  async claim(leaseOwner, leaseSeconds = 60, maxAttempts = 12) {
    const { data, error } = await this.db.rpc("claim_payment_webhook", {
      p_lease_owner: leaseOwner, p_lease_seconds: leaseSeconds, p_max_attempts: maxAttempts
    });
    if (error) throw error;
    return Array.isArray(data) ? (data[0] || null) : data;
  }

  async complete(id, leaseOwner, { success, paymentIntentId = null, error = null, deadLetter = false }) {
    const result = await this.db.rpc("complete_payment_webhook", {
      p_id: id, p_lease_owner: leaseOwner, p_success: !!success,
      p_payment_intent_id: paymentIntentId, p_last_error: error,
      p_dead_letter: !!deadLetter
    });
    if (result.error) throw result.error;
    return result.data === true;
  }
}

module.exports = { WebhookInboxStore };
