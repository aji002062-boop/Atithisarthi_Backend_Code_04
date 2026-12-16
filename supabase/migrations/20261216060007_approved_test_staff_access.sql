-- Extend the single private staff gate used for login, session validation and can_use.
-- Apply atomically after private_demo_staff. Never change public hotel availability.
set local lock_timeout = '3s';
set local statement_timeout = '30s';

-- The migration operator can SET this owner only during this transaction.
do $access$
begin
  if current_user <> 'postgres' or not exists (
    select from pg_roles where rolname='saas_control_owner'
      and not (rolcanlogin or rolsuper or rolbypassrls or rolcreaterole or rolcreatedb)
  ) or exists (
    select from pg_auth_members where roleid='saas_control_owner'::regrole
      and (inherit_option or set_option or grantor=current_user::regrole)
  ) then raise exception 'Unexpected control plane role or operator'; end if;
  if not exists (
    select from pg_proc p where p.oid='saas_control.private_demo_eligible(uuid,bigint,text)'::regprocedure
      and p.proowner='saas_control_owner'::regrole and p.prosecdef and p.prorettype='boolean'::regtype
      and p.prolang=(select oid from pg_language where lanname='sql')
      and has_function_privilege('app_auth_rpc_owner',p.oid,'EXECUTE')
      and not exists (select from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
        where a.grantee not in (p.proowner,'app_auth_rpc_owner'::regrole))
  ) then raise exception 'Unexpected private login predicate or grants'; end if;
  grant saas_control_owner to postgres with admin false, inherit false, set true granted by postgres;
end
$access$;
set local role saas_control_owner;

-- Retain both original ID bindings and their existing deadlines. Keep an exact
-- copy of the deployed SQL for rollback. Only the predicate owner can invoke it.
do $save$
declare prior text;
begin
  select prosrc into strict prior from pg_proc
    where oid='saas_control.private_demo_eligible(uuid,bigint,text)'::regprocedure;
  if position('serve-demo-grand' in prior)=0 or position('serve-demo-residency' in prior)=0
     or position('2027-03-15 09:40:00' in prior)=0 or position('serve-demo-bistro' in prior)>0
     or position('commercial_window_allowed' in prior)=0
     or position('approved_for_test' in prior)=0
     or exists(select from saas_control.runtime_config where production_activation or provider_mode<>'mock_test')
  then raise exception 'Private demo baseline or test configuration changed'; end if;
  execute format('create function saas_control.original_demo_window(tid uuid,pid bigint,slug text)
    returns boolean language sql stable security invoker set search_path=pg_catalog,saas_control as %L',prior);
  revoke all on function saas_control.original_demo_window(uuid,bigint,text)
    from public,anon,authenticated,service_role,app_tenant_runtime,app_auth_rpc_owner;
end
$save$;

-- Keep the original OID and ACL. A business key can differ from a property slug.
-- No client flag, slug alone, or grant from another tenant can authorize a request.
create or replace function saas_control.private_demo_eligible(tid uuid,pid bigint,slug text)
returns boolean language sql stable security definer set search_path=pg_catalog,saas_control as $gate$
  select exists (
    select 1 from public.hotels h
    join public.tenants t on t.id=h.tenant_id and t.status='active'
    join saas_control.tenant_lifecycle l on l.tenant_id=h.tenant_id and l.property_id=h.id
    join saas_control.subscriptions s on s.tenant_id=l.tenant_id
    join saas_control.contracts c on c.id=s.contract_id and c.tenant_id=l.tenant_id
    where h.tenant_id=$1 and h.id=$2 and h.slug=$3 and h.is_active is false
      and l.state='approved_for_test'
      and exists (select from saas_control.runtime_config r
        where r.enabled and not r.production_activation and r.provider_mode='mock_test')
      and saas_control.commercial_window_allowed(s.status,s.period_ends_at,s.grace_ends_at,clock_timestamp())
      and case when h.slug in ('serve-demo-grand','serve-demo-residency')
        then saas_control.original_demo_window(h.tenant_id,h.id,h.slug)
        else true end
  )
$gate$;

-- Exercise the real predicate under its owner before making the change visible.
do $verify$
begin
  if exists (
    select from public.hotels h join public.tenants t on t.id=h.tenant_id
    join saas_control.tenant_lifecycle l on l.tenant_id=h.tenant_id and l.property_id=h.id
    left join saas_control.subscriptions s on s.tenant_id=l.tenant_id
    left join saas_control.contracts c on c.id=s.contract_id and c.tenant_id=l.tenant_id
    where saas_control.private_demo_eligible(h.tenant_id,h.id,h.slug) is distinct from
      coalesce((not h.is_active and t.status='active' and l.state='approved_for_test'
        and c.id is not null and exists(select from saas_control.runtime_config where enabled)
        and saas_control.commercial_window_allowed(s.status,s.period_ends_at,s.grace_ends_at,clock_timestamp())
        and (h.slug not in ('serve-demo-grand','serve-demo-residency')
          or saas_control.original_demo_window(h.tenant_id,h.id,h.slug))),false)
       or saas_control.private_demo_eligible(h.tenant_id,h.id,'')
  ) then raise exception 'Test access does not match current approvals'; end if;
end
$verify$;
reset role;
revoke saas_control_owner from postgres granted by postgres restrict;
