-- Run in one transaction before rolling back private_demo_staff.
-- Return to the two originally scoped demo properties with unchanged deadlines.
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
do $restore$
declare prior text;
begin
  if not exists (select from pg_proc
      where oid='saas_control.private_demo_eligible(uuid,bigint,text)'::regprocedure
        and position('saas_control.original_demo_window(' in prosrc)>0)
  then raise exception 'Unexpected staff gate'; end if;
  select prosrc into strict prior from pg_proc
    where oid='saas_control.original_demo_window(uuid,bigint,text)'::regprocedure
      and proowner='saas_control_owner'::regrole and not prosecdef;
  execute format('create or replace function saas_control.private_demo_eligible(tid uuid,pid bigint,slug text)
    returns boolean language sql stable security definer set search_path=pg_catalog,saas_control as %L',prior);
  drop function saas_control.original_demo_window(uuid,bigint,text) restrict;
end
$restore$;
reset role;
revoke saas_control_owner from postgres granted by postgres restrict;
