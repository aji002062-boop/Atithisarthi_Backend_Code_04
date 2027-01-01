-- No backfill. The summary dispatcher only sees routing keys of opted-in sites.
create table public.staff_day_log (
  tenant_id uuid not null, property_id bigint not null, hotel_slug text not null,
  id uuid not null, seq bigint generated always as identity,
  actor bigint not null, staff bigint not null,
  action text not null check (action in ('policy','in','out','adjust','terms','advance','finalize','paid','voidAdvance','decide','request','settle')),
  business_date date not null, at timestamptz not null default clock_timestamp(),
  details jsonb not null, fingerprint text not null,
  primary key(tenant_id,property_id,id)
);
create index staff_day_by_person on public.staff_day_log(tenant_id,property_id,staff,action,seq desc);
create index staff_day_period on public.staff_day_log(tenant_id,property_id,business_date,seq);
create unique index staff_day_salary on public.staff_day_log(tenant_id,property_id,staff,business_date,action)
  where action in ('finalize','paid');
create table public.staff_approvals (
  tenant_id uuid not null, property_id bigint not null, hotel_slug text not null,
  id uuid not null, staff bigint not null, requester text not null,
  kind text not null check(kind in ('cancel','discount','complimentary','expense')),
  order_id bigint, details jsonb not null, created timestamptz not null default clock_timestamp(),
  decision text check(decision in ('approved','rejected','withdrawn')), reviewer bigint, reviewed timestamptz, reason text,
  primary key(tenant_id,property_id,id)
);
create unique index staff_approval_pending on public.staff_approvals(tenant_id,property_id,order_id)
  where decision is null;
create index staff_approval_queue on public.staff_approvals(tenant_id,property_id,staff,created desc);
create table public.staff_digest_schedule (
  tenant_id uuid not null, property_id bigint not null, hotel_slug text not null, due_at timestamptz not null,
  primary key(tenant_id,property_id)
);
create index staff_digest_due on public.staff_digest_schedule(due_at);
create table public.staff_digest (
  tenant_id uuid not null, property_id bigint not null, hotel_slug text not null,
  business_date date not null, created timestamptz not null default clock_timestamp(),
  report jsonb not null, delivery jsonb not null,
  primary key(tenant_id,property_id,business_date)
);

alter table public.staff_day_log enable row level security;
revoke all on public.staff_day_log from public,anon,authenticated,service_role,app_tenant_runtime;
grant select,insert on public.staff_day_log to app_tenant_runtime;
create policy property_scope on public.staff_day_log for all to app_tenant_runtime
  using (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
     and property_id=nullif(current_setting('app.property_id',true),'')::bigint)
  with check (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
     and property_id=nullif(current_setting('app.property_id',true),'')::bigint);

alter table public.staff_approvals enable row level security;
revoke all on public.staff_approvals from public,anon,authenticated,service_role,app_tenant_runtime;
grant select,insert,update(decision,reviewer,reviewed,reason) on public.staff_approvals to app_tenant_runtime;
create policy property_scope on public.staff_approvals for all to app_tenant_runtime
  using (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
     and property_id=nullif(current_setting('app.property_id',true),'')::bigint)
  with check (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
     and property_id=nullif(current_setting('app.property_id',true),'')::bigint);

alter table public.staff_digest_schedule enable row level security;
revoke all on public.staff_digest_schedule from public,anon,authenticated,service_role,app_tenant_runtime;
grant select,insert,update(due_at),delete on public.staff_digest_schedule to app_tenant_runtime;
create policy property_scope on public.staff_digest_schedule for all to app_tenant_runtime
  using (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
     and property_id=nullif(current_setting('app.property_id',true),'')::bigint)
  with check (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
     and property_id=nullif(current_setting('app.property_id',true),'')::bigint);

alter table public.staff_digest enable row level security;
revoke all on public.staff_digest from public,anon,authenticated,service_role,app_tenant_runtime;
grant select,insert,update(delivery) on public.staff_digest to app_tenant_runtime;
create policy property_scope on public.staff_digest for all to app_tenant_runtime
  using (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
     and property_id=nullif(current_setting('app.property_id',true),'')::bigint)
  with check (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
     and property_id=nullif(current_setting('app.property_id',true),'')::bigint);
grant select on public.staff_digest_schedule to service_role;

-- Worker has no login session. Return only current report entitlements in the bound property.
-- Acquire only the temporary SET grant used by the existing thermal migration.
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
create function saas_control.staff_digest_access() returns jsonb
language sql security definer set search_path=pg_catalog,saas_control as $$
  select jsonb_build_object(
    'food',l.business_type<>'hotel' and c.snapshot#>>'{capabilities,pos}'='true',
    'rooms',l.business_type<>'restaurant' and c.snapshot#>>'{capabilities,pms}'='true')
  from saas_control.tenant_lifecycle l
    join public.tenants t on t.id=l.tenant_id and t.status='active'
    join public.hotels h on h.tenant_id=l.tenant_id and h.id=l.property_id and h.is_active
    join saas_control.subscriptions s on s.tenant_id=l.tenant_id
    join saas_control.contracts c on c.id=s.contract_id and c.tenant_id=s.tenant_id
  where l.tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
    and l.property_id=nullif(current_setting('app.property_id',true),'')::bigint
    and l.state='approved_for_test' and c.snapshot#>>'{capabilities,reporting}'='true'
    and saas_control.commercial_window_allowed(s.status,s.period_ends_at,s.grace_ends_at,clock_timestamp())
    and exists(select from saas_control.runtime_config where enabled)
$$;
revoke all on function saas_control.staff_digest_access() from public,anon,authenticated,service_role;
grant execute on function saas_control.staff_digest_access() to app_tenant_runtime;
reset role;
revoke saas_control_owner from postgres granted by postgres restrict;
