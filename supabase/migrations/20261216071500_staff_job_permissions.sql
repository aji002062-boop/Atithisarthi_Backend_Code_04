-- Apply in one transaction.
set local lock_timeout='3s';
set local statement_timeout='30s';
-- Additive. NULL keeps the existing employee's conservative department/KDS mapping.
alter table public.hotel_staff_access add column access_profile jsonb,
  add constraint staff_access_profile_valid check (access_profile is null or (
    role='staff' and jsonb_typeof(access_profile)='object' and access_profile ?& array['job','rights']
    and jsonb_typeof(access_profile->'job')='string'
    and access_profile->>'job' in ('receptionist','cashier','waiter','kitchen','manager')
    and jsonb_typeof(access_profile->'rights')='array'
    and jsonb_array_length(access_profile->'rights') between 1 and 16
  ));
grant select (department,access_profile) on public.hotel_staff_access to app_auth_rpc_owner;

-- Match the existing private_demo_staff migration. Both grants are
-- transaction-local in effect and never visible outside the migration.
do $verify$
begin
  if current_user <> 'postgres'
    or has_schema_privilege('app_auth_rpc_owner','public','create')
    or not exists(select from pg_roles where rolname='app_auth_rpc_owner'
      and not (rolcanlogin or rolsuper or rolbypassrls or rolcreaterole or rolcreatedb))
    or exists(select from pg_auth_members where roleid='app_auth_rpc_owner'::regrole
      and (inherit_option or set_option or grantor=current_user::regrole))
    or not exists(select from pg_proc where oid='public.task4_resolve_auth_principal(text,bigint)'::regprocedure
      and proowner='app_auth_rpc_owner'::regrole and not prosecdef and prorettype='jsonb'::regtype)
    then raise exception 'Unexpected staff RPC ownership or grants'; end if;
  grant app_auth_rpc_owner to postgres with admin false, inherit false, set true granted by postgres;
  grant create on schema public to app_auth_rpc_owner;
end
$verify$;
set local role app_auth_rpc_owner;
-- Extend only the staff projection, retaining tenant, approval and subscription checks.
do $patch$
declare
  original text := pg_get_functiondef('public.task4_resolve_auth_principal(text,bigint)'::regprocedure);
  marker text := '''kds_role'', staff_user.kds_role,';
begin
  if array_length(string_to_array(original,marker),1)<>2 or position('staff_user.access_profile' in original)>0
  then raise exception 'Unexpected staff principal projection'; end if;
  execute replace(original,marker,marker || ' ''department'', staff_user.department, ''access_profile'', staff_user.access_profile,');
end
$patch$;

-- Revoke only this employee's sessions even when the compatibility KDS value stays the same.
create function public.revoke_changed_staff_access() returns trigger
language plpgsql security definer set search_path=pg_catalog as $body$
begin
  perform public.task4_revoke_principal_sessions('hotel_staff',old.id,'role_changed',null);
  return new;
end
$body$;
revoke all on function public.revoke_changed_staff_access() from public, anon, authenticated, service_role, app_tenant_runtime;
grant execute on function public.revoke_changed_staff_access() to postgres;
reset role;
create trigger staff_access_profile_changed before update of access_profile,department on public.hotel_staff_access
for each row when (old.role='staff' and old.kds_role is not distinct from new.kds_role and
  (old.access_profile is distinct from new.access_profile or
  (old.access_profile is null and old.department is distinct from new.department)))
execute function public.revoke_changed_staff_access();
set local role app_auth_rpc_owner;
revoke execute on function public.revoke_changed_staff_access() from postgres;
reset role;
revoke create on schema public from app_auth_rpc_owner;
revoke app_auth_rpc_owner from postgres granted by postgres restrict;
do $verify$
begin
  if has_schema_privilege('app_auth_rpc_owner','public','create')
    or exists(select from pg_auth_members where roleid='app_auth_rpc_owner'::regrole
      and (inherit_option or set_option or grantor=current_user::regrole))
    then raise exception 'Unexpected residual staff RPC grants'; end if;
end
$verify$;
