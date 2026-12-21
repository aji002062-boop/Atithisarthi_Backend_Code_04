-- No backfill. Only the tenant runtime may record cash or sign a close.
create table public.pos_shifts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null, property_id bigint not null, hotel_slug text not null,
  cashier_id bigint not null, cashier_name text not null,
  opening_minor bigint not null check (opening_minor >= 0),
  opened_at timestamptz not null default clock_timestamp(),
  closed_at timestamptz, closed_by bigint, close_summary jsonb,
  unique (tenant_id,property_id,hotel_slug,cashier_id,id),
  check ((closed_at is null and closed_by is null and close_summary is null)
      or (closed_at >= opened_at and closed_by is not null and close_summary is not null))
);
create unique index pos_one_open on public.pos_shifts(tenant_id,property_id,cashier_id) where closed_at is null;
create index pos_shifts_day on public.pos_shifts(tenant_id,property_id,opened_at desc);

-- One immutable row per order including add-ons. No edits to invoice snapshots or original method.
create table public.pos_collections (
  tenant_id uuid not null, property_id bigint not null, hotel_slug text not null,
  order_id bigint not null, cashier_id bigint not null, shift_id uuid,
  receipt_id uuid not null, request_hash text not null,
  paid_at timestamptz not null, amount_minor bigint not null check(amount_minor > 0),
  parts jsonb not null check (jsonb_typeof(parts)='array' and jsonb_array_length(parts) between 1 and 4),
  primary key(tenant_id,property_id,order_id),
  foreign key(tenant_id,property_id,hotel_slug,cashier_id,shift_id)
    references public.pos_shifts(tenant_id,property_id,hotel_slug,cashier_id,id)
);
create index pos_collections_by_shift on public.pos_collections(tenant_id,property_id,shift_id);
create index pos_collections_by_date on public.pos_collections(tenant_id,property_id,paid_at);
create index pos_collections_by_receipt on public.pos_collections(tenant_id,property_id,receipt_id);

create table public.property_day_closes (
  tenant_id uuid not null, property_id bigint not null, hotel_slug text not null,
  business_date date not null, report_type text not null check(report_type in ('food','rooms','combined')),
  stage text not null check(stage in ('daily','night')),
  revision integer not null check(revision > 0), source_hash text not null,
  actor_id bigint not null, actor_name text not null, signed_at timestamptz not null default clock_timestamp(),
  summary jsonb not null, primary key(tenant_id,property_id,business_date,report_type,stage,revision)
);

do $scope$
declare relation text;
begin
  foreach relation in array array['pos_shifts','pos_collections','property_day_closes'] loop
    execute format('alter table public.%I enable row level security',relation);
    execute format('revoke all on public.%I from public,anon,authenticated,service_role,app_tenant_runtime',relation);
    execute format('grant select,insert on public.%I to app_tenant_runtime',relation);
    execute format($policy$create policy property_scope on public.%I for all to app_tenant_runtime
      using (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
         and property_id=nullif(current_setting('app.property_id',true),'')::bigint)
      with check (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
         and property_id=nullif(current_setting('app.property_id',true),'')::bigint)$policy$,relation);
  end loop;
end $scope$;
grant update (closed_at,closed_by,close_summary) on public.pos_shifts to app_tenant_runtime;
create policy close_once on public.pos_shifts as restrictive for update to app_tenant_runtime
  using (closed_at is null) with check (closed_at is not null);

set local lock_timeout = '2s';
create index orders_cashier_paid_at on public.orders(tenant_id,property_id,paid_at) where paid_at is not null;
create index room_payments_cashier_date on public.room_booking_payments(tenant_id,property_id,paid_at);
create index room_checkout_cashier_date on public.room_checkout_receipts(tenant_id,property_id,paid_at);
