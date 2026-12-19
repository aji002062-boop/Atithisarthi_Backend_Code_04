-- Preserve every existing TEST receipt and all existing tenant/owner policies.
-- A LIVE reservation additionally needs the property's active LIVE binding.
set local lock_timeout='3s';
set local statement_timeout='20s';
alter table public.food_payment_refunds
  drop constraint food_payment_refunds_mode_check,
  add constraint food_payment_refunds_mode_check check(mode in ('TEST','LIVE'));
create policy bound_refund_mode on public.food_payment_refunds as restrictive
for insert to app_tenant_runtime with check (
  mode='TEST' or (mode='LIVE' and exists (
    select 1 from public.task5_get_property_gateway_status() g
    join public.payment_intents i on i.gateway_account_id=g.gateway_account_id
      and i.merchant_ref=g.merchant_ref and i.credential_ref=g.credential_ref
    where g.mode='LIVE' and g.provider='razorpay' and g.resolution_mode='PER_PROPERTY'
      and g.account_status='ACTIVE' and g.configured and g.webhook_configured
      and i.id=food_payment_refunds.intent_id and i.tenant_id=food_payment_refunds.tenant_id
      and i.property_id=food_payment_refunds.property_id
  ))
);
grant insert(mode) on public.food_payment_refunds to app_tenant_runtime;
