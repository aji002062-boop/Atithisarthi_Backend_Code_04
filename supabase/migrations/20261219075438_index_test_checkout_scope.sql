-- Use the same predicates with one scope lookup per statement. Keep the
-- original primary key for uniqueness and support tenant-scoped FK checks.
set local lock_timeout='3s';
create index test_checkout_scope on public.food_test_checkout_closures(tenant_id,property_id,intent_id);
alter policy scoped_checkout_read on public.food_test_checkout_closures using (
  tenant_id=nullif((select current_setting('app.tenant_id',true)),'')::uuid
  and property_id=nullif((select current_setting('app.property_id',true)),'')::bigint);

alter policy scoped_checkout_close on public.food_test_checkout_closures with check (
  tenant_id=nullif((select current_setting('app.tenant_id',true)),'')::uuid
  and property_id=nullif((select current_setting('app.property_id',true)),'')::bigint
  and exists(select 1 from public.hotel_staff_access h where h.tenant_id=food_test_checkout_closures.tenant_id
    and h.property_id=food_test_checkout_closures.property_id and h.id=food_test_checkout_closures.actor_id
    and h.is_active and h.role='owner')
  and exists(select 1 from public.payment_intents i
    join public.orders o on o.id=food_test_checkout_closures.order_id and o.tenant_id=i.tenant_id
      and o.property_id=i.property_id and o.hotel_slug=i.hotel_slug and i.business_order_id=o.id::text
    join public.task5_get_property_gateway_status() g on g.gateway_account_id=i.gateway_account_id
      and g.merchant_ref=i.merchant_ref and g.credential_ref=i.credential_ref
    where i.id=food_test_checkout_closures.intent_id and i.tenant_id=food_test_checkout_closures.tenant_id
      and i.property_id=food_test_checkout_closures.property_id
      and i.gateway_account_id=food_test_checkout_closures.gateway_account_id
      and i.provider_order_id=food_test_checkout_closures.provider_order_id
      and i.expected_amount_minor=food_test_checkout_closures.amount_minor
      and g.mode='TEST' and g.provider='razorpay' and g.configured and g.webhook_configured
      and g.resolution_mode='PER_PROPERTY' and g.account_status='ACTIVE'
      and i.provider='razorpay' and i.operation='FOOD_ORDER_PAYMENT' and i.currency='INR'
      and i.status='PENDING' and i.provider_payment_id is null and i.paid_at is null
      and not i.requires_reconciliation and i.last_error_code is null and i.provider_status is null
      and o.gateway_order_id=i.provider_order_id and o.payment_gateway='razorpay'
      and o.payment_amount*100=i.expected_amount_minor and o.payment_currency=i.currency
      and o.status='payment_pending' and o.payment_status='unpaid' and o.gateway_status='created'
      and o.payment_verified_at is null and o.gateway_payment_id is null and o.gateway_signature is null
      and o.gateway_transfer_id is null and o.paid_at is null and o.kitchen_status is null
      and o.billing_status='not_billed' and o.bill_number is null and o.billed_at is null
      and not exists(select 1 from public.payment_attempts a where a.payment_intent_id=i.id)
      and not exists(select 1 from public.food_payment_refunds f where f.intent_id=i.id)
      and not exists(select 1 from public.payment_webhook_inbox w where w.gateway_account_id=i.gateway_account_id
        and (w.payment_intent_id=i.id or w.payload#>>'{payload,payment,entity,order_id}'=i.provider_order_id
          or w.payload#>>'{payload,order,entity,id}'=i.provider_order_id))
  ));
