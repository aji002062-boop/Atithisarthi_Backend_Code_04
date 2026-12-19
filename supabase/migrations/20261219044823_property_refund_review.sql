-- Intent-bound food refunds only. No booking or tax document is changed.
create table public.food_payment_refunds (
  request_id uuid primary key,
  tenant_id uuid not null,
  property_id bigint not null,
  intent_id uuid not null,
  order_id bigint not null,
  actor_id bigint not null,
  payment_id text not null check(length(payment_id) between 5 and 128),
  amount_minor bigint not null check(amount_minor > 0),
  reason text not null check(reason in ('customer_request','duplicate','service_issue')),
  mode text not null default 'TEST' check(mode = 'TEST'),
  status text not null default 'unknown' check(status in ('unknown','pending','processed','failed')),
  provider_refund_id text unique,
  created_at timestamptz not null default clock_timestamp(),
  reviewed_at timestamptz,
  foreign key (tenant_id,property_id,intent_id)
    references public.payment_intents(tenant_id,property_id,id),
  check ((status='unknown') = (provider_refund_id is null))
);
create unique index food_refund_in_flight on public.food_payment_refunds(intent_id)
  where status in ('unknown','pending');
create index food_refund_order on public.food_payment_refunds(tenant_id,property_id,order_id) where status='processed';
create index food_refund_history on public.food_payment_refunds(tenant_id,property_id,intent_id,created_at desc);
alter table public.food_payment_refunds enable row level security;
alter table public.food_payment_refunds force row level security;
revoke all on public.food_payment_refunds from public, anon, authenticated, service_role, app_tenant_runtime;
grant select, insert(request_id,tenant_id,property_id,intent_id,order_id,actor_id,payment_id,amount_minor,reason),
  update(provider_refund_id,status,reviewed_at) on public.food_payment_refunds to app_tenant_runtime;
create policy scoped_refund_read on public.food_payment_refunds for select to app_tenant_runtime using (
  tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid and property_id=nullif(current_setting('app.property_id',true),'')::bigint);
create policy scoped_refund_request on public.food_payment_refunds for insert to app_tenant_runtime with check (
  tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid and property_id=nullif(current_setting('app.property_id',true),'')::bigint
  and status='unknown' and exists (
    select 1 from public.payment_intents i join public.orders o on o.id=food_payment_refunds.order_id
    where i.id=food_payment_refunds.intent_id and i.tenant_id=food_payment_refunds.tenant_id and i.property_id=food_payment_refunds.property_id
      and o.tenant_id=i.tenant_id and o.property_id=i.property_id and i.business_order_id=o.id::text
      and i.provider='razorpay' and i.operation='FOOD_ORDER_PAYMENT' and i.gateway_account_id is not null
      and i.status='PAID' and i.currency='INR' and i.expected_amount_minor>=food_payment_refunds.amount_minor
      and i.provider_payment_id=food_payment_refunds.payment_id and o.gateway_payment_id=i.provider_payment_id
      and o.gateway_order_id=i.provider_order_id and o.payment_status='paid' and o.payment_verified_at is not null)
  and exists(select 1 from public.hotel_staff_access h where h.tenant_id=food_payment_refunds.tenant_id
    and h.property_id=food_payment_refunds.property_id and h.id=food_payment_refunds.actor_id and h.is_active and h.role='owner'));
create policy scoped_refund_result on public.food_payment_refunds for update to app_tenant_runtime using (
  tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid and property_id=nullif(current_setting('app.property_id',true),'')::bigint
  and status in ('unknown','pending')) with check (
  tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid and property_id=nullif(current_setting('app.property_id',true),'')::bigint
  and status in ('pending','processed','failed'));
