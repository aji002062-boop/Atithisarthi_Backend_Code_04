-- The daily worker must honor the same time-limited private eligibility as staff login.
-- No activation flag, subscription, staff entitlement or public route changes.
set local lock_timeout='3s';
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
create or replace function saas_control.staff_digest_access() returns jsonb
language sql security definer set search_path=pg_catalog,saas_control as $$
  select jsonb_build_object(
    'private',not h.is_active,
    'food',l.business_type<>'hotel' and c.snapshot#>>'{capabilities,pos}'='true',
    'rooms',l.business_type<>'restaurant' and c.snapshot#>>'{capabilities,pms}'='true')
  from saas_control.tenant_lifecycle l
    join public.tenants t on t.id=l.tenant_id and t.status='active'
    join public.hotels h on h.tenant_id=l.tenant_id and h.id=l.property_id
      and (h.is_active or (h.is_active is false and saas_control.private_demo_eligible(h.tenant_id,h.id,h.slug)))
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
