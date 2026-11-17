-- TASK 8 / ORDERING-COD-REPAIR-15. Confirm isolated staging bshkrtyrykaxaypzntzv.
-- Run the entire file. The only durable change is one non-grantable column SELECT.
begin;
set local lock_timeout = '2s';
set local statement_timeout = '15s';
set local search_path = pg_catalog, public;

do $task8_cod_repair$
declare
  expected_operator constant name := 'postgres';
  owner_id oid := to_regrole('saas_control_owner');
  runtime_id oid := to_regrole('app_tenant_runtime');
  operator_id oid := to_regrole(expected_operator);
  ordering_id oid := 'public.hotel_ordering_settings'::regclass;
  cod_number smallint;
  before_state jsonb;
  after_state jsonb;
  before_grants jsonb;
  after_grants jsonb;
  expected_grant jsonb;
  state jsonb;
  direct_select_count integer;
  already_present boolean;
  pass integer;
begin
  if current_user <> expected_operator or session_user <> expected_operator or current_database() <> 'postgres'
     or current_setting('server_version_num')::integer / 10000 <> 17
     or current_setting('session_replication_role') <> 'origin'
     or not exists (select from pg_roles where oid = operator_id and rolcanlogin and rolbypassrls and not rolsuper)
     or not exists (select from pg_class where oid = ordering_id and relowner = operator_id and relkind = 'r'
                    and relrowsecurity and relforcerowsecurity)
     or not exists (select from pg_roles where oid = owner_id and not rolcanlogin and not rolinherit
                    and not rolsuper and not rolbypassrls and not rolcreaterole and not rolcreatedb and not rolreplication)
     or pg_has_role(operator_id, owner_id, 'SET') is distinct from false
     or pg_has_role(operator_id, owner_id, 'USAGE') is distinct from false then
    raise exception 'TASK8_COD_REPAIR_AUTHORITY_MISMATCH';
  end if;

  -- Serialize repeated use of this patch and bound the short catalog window.
  perform pg_advisory_xact_lock(hashtextextended('task8-ordering-cod-select-repair-v1', 0));
  lock table public.hotel_ordering_settings in share update exclusive mode;
  select attnum into cod_number from pg_attribute where attrelid = ordering_id
    and attname = 'cash_on_delivery_enabled' and atttypid = 'boolean'::regtype and not attisdropped;
  if cod_number is null then raise exception 'TASK8_COD_REPAIR_COLUMN_MISMATCH'; end if;
  expected_grant := jsonb_build_object('column', cod_number, 'grantor', operator_id,
    'grantee', owner_id, 'privilege', 'SELECT', 'grantable', false);

  for pass in 0..1 loop
    select jsonb_build_object(
      'relation', (select jsonb_build_object('owner', relowner, 'kind', relkind, 'rls', relrowsecurity,
                     'forceRls', relforcerowsecurity, 'acl', relacl::text) from pg_class where oid = ordering_id),
      'columns', (select jsonb_agg(jsonb_build_object('number', attnum, 'name', attname, 'type', atttypid,
                     'notNull', attnotnull, 'identity', attidentity, 'generated', attgenerated) order by attnum)
                  from pg_attribute where attrelid = ordering_id and attnum > 0 and not attisdropped),
      'memberships', (select coalesce(jsonb_agg(to_jsonb(m) order by m.roleid, m.member, m.grantor), '[]'::jsonb)
                     from pg_auth_members m where m.roleid in (owner_id, runtime_id) or m.member in (owner_id, runtime_id)),
      'policies', (select jsonb_object_agg(polname, jsonb_build_object('command', polcmd, 'permissive', polpermissive,
                     'ownerOnly', polroles = array[owner_id], 'using', md5(pg_get_expr(polqual, polrelid)),
                     'check', md5(pg_get_expr(polwithcheck, polrelid)))) from pg_policy
                  where polrelid = ordering_id and polname in ('task8_setup_read', 'task8_draft_config_update')),
      'routine', (select jsonb_build_object('owner', proowner, 'definer', prosecdef,
                     'fingerprint', md5(replace(pg_get_functiondef(oid), E'\r\n', E'\n')))
                  from pg_proc where oid = to_regprocedure('saas_control.realize_step(uuid,bigint,text,jsonb)')),
      'runtime', (select jsonb_build_object('rows', count(*), 'enabled', bool_or(enabled),
                     'production', bool_or(production_activation), 'mode', max(provider_mode)) from saas_control.runtime_config),
      'grants', (select count(*) from saas_control.admin_grants),
      'managed', (select count(*) from saas_control.tenant_lifecycle),
      'plans', (select count(*) from saas_control.plan_versions),
      'contracts', (select count(*) from saas_control.contracts),
      'subscriptions', (select count(*) from saas_control.subscriptions),
      'invoices', (select count(*) from saas_control.invoices),
      'payments', (select count(*) from saas_control.payment_evidence),
      'ownerTableSelect', has_table_privilege(owner_id, ordering_id, 'SELECT'),
      'ownerCodUpdate', has_column_privilege(owner_id, ordering_id, cod_number, 'UPDATE'),
      'runtimeCodSelect', has_column_privilege(runtime_id, ordering_id, cod_number, 'SELECT'),
      'ownerAuditInsert', has_any_column_privilege(owner_id, 'public.hotel_ordering_settings_audit'::regclass, 'INSERT')
    ) into state;

    if state->'runtime' is distinct from '{"rows":1,"enabled":false,"production":false,"mode":"mock_test"}'::jsonb
       or state->'policies' is distinct from '{"task8_setup_read":{"command":"r","permissive":true,"ownerOnly":true,"using":"d7ff6bb946c93d542130fecf56d7c0de","check":null},"task8_draft_config_update":{"command":"w","permissive":true,"ownerOnly":true,"using":"d7ff6bb946c93d542130fecf56d7c0de","check":"d7ff6bb946c93d542130fecf56d7c0de"}}'::jsonb
       or state->'routine' is distinct from jsonb_build_object('owner', owner_id, 'definer', false,
            'fingerprint', 'd72b558e158d89cdd13cc1cbece4cf75')
       or state->'ownerTableSelect' is distinct from 'false'::jsonb
       or state->'ownerCodUpdate' is distinct from 'true'::jsonb
       or state->'runtimeCodSelect' is distinct from 'true'::jsonb
       or state->'ownerAuditInsert' is distinct from 'false'::jsonb
       or exists (select from jsonb_each(state) x where x.key in
          ('grants','managed','plans','contracts','subscriptions','invoices','payments') and x.value <> '0'::jsonb)
       or row_security_active('saas_control.runtime_config'::regclass)
       or row_security_active('saas_control.admin_grants'::regclass)
       or row_security_active('saas_control.tenant_lifecycle'::regclass) then
      raise exception 'TASK8_COD_REPAIR_PREFLIGHT_MISMATCH';
    end if;

    select coalesce(jsonb_agg(jsonb_build_object('column', a.attnum, 'grantor', g.grantor,
             'grantee', g.grantee, 'privilege', g.privilege_type, 'grantable', g.is_grantable)
             order by a.attnum, g.grantor, g.grantee, g.privilege_type, g.is_grantable), '[]'::jsonb)
      into after_grants
    from pg_attribute a cross join lateral aclexplode(a.attacl) g
    where a.attrelid = ordering_id and a.attnum > 0 and not a.attisdropped;

    if pass = 0 then
      before_state := state;
      before_grants := after_grants;
      select count(*) into direct_select_count from jsonb_array_elements(before_grants) x
        where x->'column' = to_jsonb(cod_number) and x->'grantee' = to_jsonb(owner_id) and x->>'privilege' = 'SELECT';
      already_present := has_column_privilege(owner_id, ordering_id, cod_number, 'SELECT');
      if already_present then
        if direct_select_count <> 1 or not (before_grants @> jsonb_build_array(expected_grant)) then
          raise exception 'TASK8_COD_REPAIR_UNEXPECTED_SELECT_SOURCE';
        end if;
      else
        if direct_select_count <> 0 then raise exception 'TASK8_COD_REPAIR_UNEXPECTED_ACL'; end if;
        execute format('grant select (cash_on_delivery_enabled) on table public.hotel_ordering_settings to saas_control_owner granted by %I', expected_operator);
      end if;
    else
      after_state := state;
    end if;
  end loop;

  if after_state is distinct from before_state
     or not has_column_privilege(owner_id, ordering_id, cod_number, 'SELECT')
     or not (after_grants @> jsonb_build_array(expected_grant))
     or (select count(*) from jsonb_array_elements(after_grants)) <>
        (select count(*) + case when already_present then 0 else 1 end from jsonb_array_elements(before_grants))
     or exists (select value from jsonb_array_elements(before_grants)
                except select value from jsonb_array_elements(after_grants))
     or exists (select value from jsonb_array_elements(after_grants)
                except (select value from jsonb_array_elements(before_grants) union all select expected_grant)) then
    raise exception 'TASK8_COD_REPAIR_UNEXPECTED_DELTA';
  end if;
end
$task8_cod_repair$;
commit;

-- Return the effective post-commit state even on a harmless retry.
begin read only;
set local statement_timeout = '10s';
select jsonb_build_object(
  'check', 'TASK8_ORDERING_COD_SELECT_REPAIR_V1',
  'ownerHasCodSelect', has_column_privilege('saas_control_owner', 'public.hotel_ordering_settings', 'cash_on_delivery_enabled', 'SELECT'),
  'ownerHasTableSelect', has_table_privilege('saas_control_owner', 'public.hotel_ordering_settings', 'SELECT'),
  'ownerHasCodUpdate', has_column_privilege('saas_control_owner', 'public.hotel_ordering_settings', 'cash_on_delivery_enabled', 'UPDATE'),
  'runtimeHasCodSelect', has_column_privilege('app_tenant_runtime', 'public.hotel_ordering_settings', 'cash_on_delivery_enabled', 'SELECT'),
  'ownerHasAuditInsert', has_any_column_privilege('saas_control_owner', 'public.hotel_ordering_settings_audit', 'INSERT'),
  'runtimeConfig', (select jsonb_build_object('rows', count(*), 'enabled', bool_or(enabled),
       'productionActivation', bool_or(production_activation), 'providerMode', max(provider_mode)) from saas_control.runtime_config),
  'adminGrants', (select count(*) from saas_control.admin_grants),
  'managedTenants', (select count(*) from saas_control.tenant_lifecycle),
  'capturedAt', current_timestamp
) as task8_result;
commit;
