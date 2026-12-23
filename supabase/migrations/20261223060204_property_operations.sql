-- Immutable property journals. No backfill and no triggers on operational tables.
create table public.property_operations (
  tenant_id uuid not null,
  property_id bigint not null,
  hotel_slug text not null,
  id uuid not null,
  seq bigint generated always as identity,
  recorded_at timestamptz not null default clock_timestamp(),
  actor_id bigint not null,
  actor_name text not null,
  kind text not null check (kind in ('stock','recipe','supplier','customer','purchase','return',
    'waste','count','supplierPayment','credit','recovery','expense','float','move','split','void','edit')),
  subject text not null,
  request_hash text not null,
  details jsonb not null check (jsonb_typeof(details)='object'),
  primary key(tenant_id,property_id,id)
);
create index property_ops_chronology on public.property_operations(tenant_id,property_id,seq);
create index property_ops_subject on public.property_operations(tenant_id,property_id,kind,subject,seq desc);
alter table public.property_operations enable row level security;
revoke all on public.property_operations from public,anon,authenticated,service_role,app_tenant_runtime;
grant select,insert on public.property_operations to app_tenant_runtime;
create policy property_scope on public.property_operations for all to app_tenant_runtime
  using (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
     and property_id=nullif(current_setting('app.property_id',true),'')::bigint)
  with check (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
     and property_id=nullif(current_setting('app.property_id',true),'')::bigint);
