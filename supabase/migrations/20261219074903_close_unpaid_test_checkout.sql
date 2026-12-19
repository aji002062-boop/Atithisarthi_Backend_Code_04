-- Mark abandoned, never-attempted TEST checkouts outside the financial ledger.
-- Revert UI/API independently. Retain this ledger and finality guards while
-- any closure exists. Never delete a closure to retry or settle an order.
set local lock_timeout='3s';
set local statement_timeout='20s';

create table public.food_test_checkout_closures (
  intent_id uuid primary key,
  tenant_id uuid not null,
  property_id bigint not null,
  order_id bigint not null,
  actor_id bigint not null,
  gateway_account_id uuid not null,
  provider_order_id text not null,
  amount_minor bigint not null check(amount_minor>0),
  mode text not null default 'TEST' check(mode='TEST'),
  reason text not null default 'unattempted' check(reason='unattempted'),
  evidence_digest text not null check(evidence_digest ~ '^[a-f0-9]{64}$'),
  closed_at timestamptz not null default clock_timestamp(),
  foreign key (tenant_id,property_id,intent_id)
    references public.payment_intents(tenant_id,property_id,id),
  unique(tenant_id,property_id,order_id),
  unique(gateway_account_id,provider_order_id)
);
alter table public.food_test_checkout_closures enable row level security;
alter table public.food_test_checkout_closures force row level security;
revoke all on public.food_test_checkout_closures from public,anon,authenticated,service_role,app_tenant_runtime;
grant select,insert(intent_id,tenant_id,property_id,order_id,actor_id,gateway_account_id,provider_order_id,amount_minor,evidence_digest)
  on public.food_test_checkout_closures to app_tenant_runtime;

create policy scoped_checkout_read on public.food_test_checkout_closures for select to app_tenant_runtime using (
  tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
  and property_id=nullif(current_setting('app.property_id',true),'')::bigint);

create policy scoped_checkout_close on public.food_test_checkout_closures for insert to app_tenant_runtime with check (
  tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
  and property_id=nullif(current_setting('app.property_id',true),'')::bigint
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

-- Finalization RPCs and service workers run outside tenant RLS. A late TEST
-- event must remain in the durable inbox for investigation, never reach KOT.
create function public.guard_closed_food_test_checkout()
returns trigger language plpgsql security definer set search_path=pg_catalog as $$
begin
  if tg_table_name='payment_intents' then
    if exists(select from public.food_test_checkout_closures c where c.intent_id=old.id) then
      raise exception using errcode='23514',message='TEST_CHECKOUT_CLOSED';
    end if;
  elsif exists(select from public.food_test_checkout_closures c where c.order_id=old.id
      and c.tenant_id=old.tenant_id and c.property_id=old.property_id) then
    raise exception using errcode='23514',message='TEST_CHECKOUT_CLOSED';
  end if;
  return new;
end $$;
revoke all on function public.guard_closed_food_test_checkout() from public,anon,authenticated,service_role,app_tenant_runtime;
create trigger closed_food_test_intent before update on public.payment_intents
  for each row when (old.status='PENDING' and old.gateway_account_id is not null and old.provider_order_id is not null)
  execute function public.guard_closed_food_test_checkout();
create trigger closed_food_test_order before update of status,kitchen_status,payment_status,billing_status,
  gateway_order_id,gateway_payment_id,payment_verified_at,gateway_status,paid_at,billed_at on public.orders
  for each row when (old.status='payment_pending' and old.gateway_order_id is not null)
  execute function public.guard_closed_food_test_checkout();
