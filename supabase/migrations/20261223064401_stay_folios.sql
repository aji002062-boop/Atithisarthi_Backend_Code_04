-- Booking, invoice, payment and public release tables remain unchanged.
create table public.stay_folio_events (
  tenant_id uuid not null,
  property_id bigint not null,
  hotel_slug text not null,
  id uuid not null,
  seq bigint generated always as identity,
  actor_id bigint not null,
  actor_name text not null,
  kind text not null check(kind in ('group','link','company','venue','event','stage','service','cancel','route','receipt','statement','delivery')),
  subject text not null,
  recorded_at timestamptz not null default clock_timestamp(),
  fingerprint text not null,
  details jsonb not null check(jsonb_typeof(details)='object'),
  primary key(tenant_id,property_id,id)
);
create index stay_events_history on public.stay_folio_events(tenant_id,property_id,seq);
create index stay_events_subject on public.stay_folio_events(tenant_id,property_id,subject,kind);
create unique index stay_receipt_reference on public.stay_folio_events
  (tenant_id,property_id,lower(details->>'reference')) where kind='receipt';
alter table public.stay_folio_events enable row level security;
revoke all on public.stay_folio_events from public,anon,authenticated,service_role,app_tenant_runtime;
grant select,insert on public.stay_folio_events to app_tenant_runtime;
create policy property_scope on public.stay_folio_events for all to app_tenant_runtime
  using (tenant_id=(select nullif(current_setting('app.tenant_id',true),'')::uuid)
     and property_id=(select nullif(current_setting('app.property_id',true),'')::bigint))
  with check (tenant_id=(select nullif(current_setting('app.tenant_id',true),'')::uuid)
     and property_id=(select nullif(current_setting('app.property_id',true),'')::bigint));
