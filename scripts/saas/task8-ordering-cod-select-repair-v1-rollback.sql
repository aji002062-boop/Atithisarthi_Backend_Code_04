-- TASK 8 / ORDERING-COD-REPAIR-15 recovery. Use only to reverse this exact grant.
-- Confirm isolated staging bshkrtyrykaxaypzntzv and keep Task 8 OFF.
begin;
set local lock_timeout = '2s';
set local statement_timeout = '15s';
set local search_path = pg_catalog, public;

do $task8_cod_revert$
declare
  expected_operator constant name := 'postgres';
  operator_id oid := to_regrole(expected_operator);
  owner_id oid := to_regrole('saas_control_owner');
  relation_id oid := 'public.hotel_ordering_settings'::regclass;
  cod_number smallint;
  original_acl aclitem[];
  table_acl aclitem[];
  other_acl jsonb;
  remaining_acl jsonb;
begin
  if current_user <> expected_operator or session_user <> expected_operator or current_database() <> 'postgres'
     or not exists (select from pg_roles where oid = operator_id and rolcanlogin and rolbypassrls and not rolsuper)
     or not exists (select from pg_class where oid = relation_id and relowner = operator_id and relrowsecurity and relforcerowsecurity)
     or not exists (select from saas_control.runtime_config where singleton and not enabled and not production_activation and provider_mode = 'mock_test')
     or (select count(*) from saas_control.runtime_config) <> 1
     or exists (select from saas_control.admin_grants)
     or exists (select from saas_control.tenant_lifecycle) then
    raise exception 'TASK8_COD_REVERT_PROFILE_MISMATCH';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('task8-ordering-cod-select-repair-v1', 0));
  lock table public.hotel_ordering_settings in share update exclusive mode;
  select relacl into table_acl from pg_class where oid = relation_id;
  select attnum, attacl into cod_number, original_acl from pg_attribute
    where attrelid = relation_id and attname = 'cash_on_delivery_enabled' and not attisdropped;
  if (select count(*) from aclexplode(original_acl) where grantee = owner_id and privilege_type = 'SELECT') <> 1
     or not exists (select from aclexplode(original_acl) where grantee = owner_id and grantor = operator_id
                    and privilege_type = 'SELECT' and not is_grantable)
     or has_table_privilege(owner_id, relation_id, 'SELECT') then
    raise exception 'TASK8_COD_REVERT_EXACT_GRANT_REQUIRED';
  end if;
  select coalesce(jsonb_agg(to_jsonb(a) order by grantor, grantee, privilege_type, is_grantable), '[]'::jsonb)
    into other_acl from aclexplode(original_acl) a
    where not (grantor = operator_id and grantee = owner_id and privilege_type = 'SELECT' and not is_grantable);
  execute format('revoke select (cash_on_delivery_enabled) on table public.hotel_ordering_settings from saas_control_owner granted by %I restrict', expected_operator);
  select coalesce(jsonb_agg(to_jsonb(g) order by g.grantor, g.grantee, g.privilege_type, g.is_grantable), '[]'::jsonb)
    into remaining_acl from pg_attribute a cross join lateral aclexplode(a.attacl) g
    where a.attrelid = relation_id and a.attnum = cod_number;
  if remaining_acl is distinct from other_acl
     or (select relacl from pg_class where oid = relation_id) is distinct from table_acl
     or has_column_privilege(owner_id, relation_id, cod_number, 'SELECT') then
    raise exception 'TASK8_COD_REVERT_UNEXPECTED_DELTA';
  end if;
end
$task8_cod_revert$;
commit;

select jsonb_build_object('check', 'TASK8_ORDERING_COD_SELECT_REVERT_V1',
  'ownerHasCodSelect', has_column_privilege('saas_control_owner', 'public.hotel_ordering_settings', 'cash_on_delivery_enabled', 'SELECT')) as task8_result;
