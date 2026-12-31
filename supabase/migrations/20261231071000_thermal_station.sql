-- Opt-in Windows stations. No backfill or writes/triggers on the operational tables.
set local lock_timeout='3s';
create table public.thermal_stations (
 tenant_id uuid not null, property_id bigint not null, hotel_slug text not null,
 owner_id bigint not null, version int not null default 1,
 pairing_hash text, pairing_until timestamptz, device_hash text, expires_at timestamptz,
 last_seen timestamptz, printers jsonb not null default '[]',
 settings jsonb not null default '{}', enabled_since timestamptz,
 primary key(tenant_id,property_id,hotel_slug)
);
create table public.thermal_jobs (
 tenant_id uuid not null, property_id bigint not null, hotel_slug text not null,
 id uuid primary key default gen_random_uuid(), serial_no bigint generated always as identity,
 route text not null check(route in ('kitchen','counter')),
 ticket text not null, order_id bigint, round_no int, fingerprint text not null,
 kind text not null, slip jsonb not null, actor_id bigint,
 state text not null default 'waiting' check(state in ('waiting','sent','uncertain','spooled','failed','skipped')),
 attempt uuid, attempts integer not null default 0, created_at timestamptz not null default now(),
 updated_at timestamptz not null default now(), retry_by bigint, retry_at timestamptz,
 foreign key(tenant_id,property_id,hotel_slug) references public.thermal_stations
);
create index thermal_latest on public.thermal_jobs(tenant_id,property_id,ticket,serial_no desc);
create index thermal_recent on public.thermal_jobs(tenant_id,property_id,serial_no desc);
create index thermal_waiting on public.thermal_jobs(tenant_id,property_id,state,serial_no) where state in ('waiting','sent','uncertain','failed');
alter table public.thermal_stations enable row level security;
alter table public.thermal_jobs enable row level security;
revoke all on public.thermal_stations,public.thermal_jobs from public,anon,authenticated,service_role,app_tenant_runtime;
grant select,insert,update on public.thermal_stations,public.thermal_jobs to app_tenant_runtime;
grant delete on public.thermal_jobs to app_tenant_runtime;
create policy thermal_station_scope on public.thermal_stations for all to app_tenant_runtime
 using (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
 and property_id=nullif(current_setting('app.property_id',true),'')::bigint)
 with check (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
 and property_id=nullif(current_setting('app.property_id',true),'')::bigint);
create policy thermal_job_scope on public.thermal_jobs for all to app_tenant_runtime
 using (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
 and property_id=nullif(current_setting('app.property_id',true),'')::bigint)
 with check (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
 and property_id=nullif(current_setting('app.property_id',true),'')::bigint);

-- Follow promotion_access: the device has no general SaaS privileges or interactive session.
do $access$
begin
 if current_user <> 'postgres' or not exists (
  select from pg_roles where rolname='saas_control_owner'
  and not (rolcanlogin or rolsuper or rolbypassrls or rolcreaterole or rolcreatedb)
 ) or exists (select from pg_auth_members where roleid='saas_control_owner'::regrole
   and (inherit_option or set_option or grantor=current_user::regrole))
 then raise exception 'Unexpected control plane operator'; end if;
 grant saas_control_owner to postgres with admin false, inherit false, set true granted by postgres;
end
$access$;
set local role saas_control_owner;
create function saas_control.thermal_access() returns boolean language sql
 security definer set search_path=pg_catalog,saas_control as $$
 select exists(select from saas_control.tenant_lifecycle l
   join public.tenants t on t.id=l.tenant_id and t.status='active'
   join saas_control.subscriptions s on s.tenant_id=l.tenant_id
   join saas_control.contracts c on c.id=s.contract_id and c.tenant_id=s.tenant_id
   where l.tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
     and l.property_id=nullif(current_setting('app.property_id',true),'')::bigint
     and l.state='approved_for_test' and l.business_type<>'hotel'
     and c.snapshot#>>'{capabilities,pos}'='true'
     and saas_control.commercial_window_allowed(s.status,s.period_ends_at,s.grace_ends_at,clock_timestamp())
     and exists(select from saas_control.runtime_config where enabled))
$$;
revoke all on function saas_control.thermal_access() from public,anon,authenticated,service_role;
grant execute on function saas_control.thermal_access() to app_tenant_runtime;
reset role;
revoke saas_control_owner from postgres granted by postgres restrict;
-- Rollback: stop stations, revert API/UI, retain tables with RLS. No order or bill changes to undo.
