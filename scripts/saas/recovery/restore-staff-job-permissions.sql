-- Roll back application first. Preserve assignments for recovery. Do not drop live staff data.
begin;
drop trigger staff_access_profile_changed on public.hotel_staff_access;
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
drop function public.revoke_changed_staff_access();
do $patch$
declare
  original text := pg_get_functiondef('public.task4_resolve_auth_principal(text,bigint)'::regprocedure);
  extension text := ' ''department'', staff_user.department, ''access_profile'', staff_user.access_profile,';
begin
  if position(extension in original)=0 then raise exception 'Staff projection changed'; end if;
  execute replace(original,extension,'');
end
$patch$;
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
revoke select(department,access_profile) on public.hotel_staff_access from app_auth_rpc_owner;
alter table public.hotel_staff_access rename column access_profile to archived_access_profile;
alter table public.hotel_staff_access rename constraint staff_access_profile_valid to archived_staff_access_profile_valid;
commit;
