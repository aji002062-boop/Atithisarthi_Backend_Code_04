"use strict";

// Evidence is scoped to the CURRENT property account and credential. An
// unsuccessful webhook or another property's payment cannot prove a refund.
async function readGatewayEvidence(client,scope,gateway) {
  const {rows:[row]}=await client.query(`
    select max(w.processed_at) filter(where w.status='PROCESSED' and w.webhook_secret_ref is not null
        and w.event_type in ('payment.captured','order.paid') and i.status='PAID'
        and w.payload#>>'{payload,payment,entity,id}'=i.provider_payment_id
        and w.payload#>>'{payload,payment,entity,order_id}'=i.provider_order_id
        and w.payload#>>'{payload,payment,entity,captured}'='true') as last_capture,
      max(w.processed_at) filter(where w.status='PROCESSED' and w.webhook_secret_ref is not null
        and w.event_type='refund.processed' and i.status='PAID'
        and w.payload#>>'{payload,refund,entity,status}'='processed'
        and exists(select 1 from public.food_payment_refunds r
          where r.tenant_id=$1 and r.property_id=$2 and r.intent_id=i.id and r.mode=$7
          and r.status='processed' and r.payment_id=i.provider_payment_id
          and r.provider_refund_id=w.payload#>>'{payload,refund,entity,id}'
          and r.payment_id=w.payload#>>'{payload,refund,entity,payment_id}'
          and r.request_id::text=w.payload#>>'{payload,refund,entity,receipt}'
          and r.amount_minor::text=w.payload#>>'{payload,refund,entity,amount}')) as last_refund,
      count(*) filter(where w.status not in ('PROCESSED','IGNORED'))::int as unresolved,
      (select count(*)::int from public.food_payment_refunds r where r.tenant_id=$1
        and r.property_id=$2 and r.status in ('unknown','pending')) as open_refunds,
      (select count(*)::int from public.payment_intents p where p.tenant_id=$1 and p.property_id=$2
        and p.hotel_slug=$3 and p.provider='razorpay' and p.gateway_account_id=$6
        and (p.requires_reconciliation or p.status='AUTHORIZED'
          or (p.status in ('PENDING','CREATED') and p.provider_order_id is not null
            and not exists(select 1 from public.food_test_checkout_closures x where x.intent_id=p.id
              and x.tenant_id=p.tenant_id and x.property_id=p.property_id and x.gateway_account_id=p.gateway_account_id
              and x.provider_order_id=p.provider_order_id and x.mode=$7 and p.status='PENDING'
              and p.provider_payment_id is null and not exists(select 1 from public.payment_attempts a
                where a.payment_intent_id=p.id))))) as open_payments
    from public.payment_webhook_inbox w left join public.payment_intents i on i.id=w.payment_intent_id
      and i.tenant_id=w.tenant_id and i.property_id=w.property_id and i.gateway_account_id=w.gateway_account_id
      and i.hotel_slug=$3 and i.merchant_ref=$4 and i.credential_ref=$5 and i.provider='razorpay'
      and i.operation='FOOD_ORDER_PAYMENT'
    where w.tenant_id=$1 and w.property_id=$2 and w.merchant_ref=$4 and w.provider='razorpay'
      and w.gateway_account_id=$6`,
    [scope.tenantId,scope.propertyId,scope.propertySlug,gateway.merchantRef,gateway.credentialRef,gateway.accountId,gateway.mode]);
  return {
    lastCapture:row.last_capture,lastRefund:row.last_refund,
    unresolved:row.unresolved+gateway.unlinked,openRefunds:row.open_refunds,openPayments:row.open_payments
  };
}

// Fees are inclusive of the tax component. Limit this lookup to the current
// review page and the exact authenticated capture. A payment's net credit
// cannot establish the merchant's spendable balance after settlement.
async function captureFees(client,scope,gateway,ids) {
  if(!ids.length || !gateway.accountId)return new Map();
  const {rows}=await client.query(`
    select i.id, min(w.payload#>>'{payload,payment,entity,fee}') as fee
    from public.payment_intents i join public.payment_webhook_inbox w
      on w.payment_intent_id=i.id and w.tenant_id=i.tenant_id and w.property_id=i.property_id
      and w.gateway_account_id=i.gateway_account_id and w.merchant_ref=i.merchant_ref
      and w.provider=i.provider
    where i.tenant_id=$1 and i.property_id=$2 and i.hotel_slug=$3 and i.gateway_account_id=$4
      and i.merchant_ref=$5 and i.credential_ref=$6 and i.id=any($7::uuid[])
      and i.provider='razorpay' and i.operation='FOOD_ORDER_PAYMENT' and i.status='PAID'
      and w.status='PROCESSED' and w.webhook_secret_ref is not null and w.event_type='payment.captured'
      and w.payload#>>'{payload,payment,entity,id}'=i.provider_payment_id
      and w.payload#>>'{payload,payment,entity,order_id}'=i.provider_order_id
      and w.payload#>>'{payload,payment,entity,captured}'='true'
      and w.payload#>>'{payload,payment,entity,amount}'=i.expected_amount_minor::text
      and w.payload#>>'{payload,payment,entity,currency}'=i.currency and i.currency='INR'
    group by i.id having count(distinct w.payload#>>'{payload,payment,entity,fee}')=1`,
    [scope.tenantId,scope.propertyId,scope.propertySlug,gateway.accountId,gateway.merchantRef,gateway.credentialRef,ids]);
  return new Map(rows.filter(r=>/^\d{1,10}$/.test(r.fee)).map(r=>[r.id,Number(r.fee)]));
}

function verifiedTestCycle(gateway,proof) {
  return gateway.mode==="TEST" && !!gateway.accountId && !!gateway.credentialRef && !!gateway.merchantRef &&
    gateway.perHotelFeatureEnabled===true && gateway.configured===true && gateway.secretConfigured===true &&
    gateway.webhookConfigured===true && gateway.resolutionMode==="PER_PROPERTY" && gateway.status==="ACTIVE" &&
    !!proof.lastCapture && !!proof.lastRefund && proof.unresolved===0 && proof.openRefunds===0 && proof.openPayments===0;
}
module.exports={readGatewayEvidence,verifiedTestCycle,captureFees};
