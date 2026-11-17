-- TASK 8 / STAGING-AUTHORIZATION-10. Confirm the isolated staging project in the dashboard.
-- Replace only the placeholder with adminUser.sessionId from a fresh hosted TEST /api/auth/me.
-- Run the whole file. The block also rolls back its changes if run on its own.
begin;
set local lock_timeout = '2s';
set local statement_timeout = '30s';
set local search_path = pg_catalog, public;
set local row_security = on;

do $task8_overview_smoke$
declare
  session_input constant text := 'REPLACE_WITH_FRESH_TEST_SESSION_ID';
  session_id uuid;
  session_version bigint;
  admin_id bigint;
  result jsonb;
  stage text := 'operator';
  probe_complete boolean := false;
  relation regclass;
  operator_id oid := to_regrole('postgres');
  grantor_id oid := to_regrole('supabase_admin');
  owner_id oid := to_regrole('saas_control_owner');
  runtime_id oid := to_regrole('app_tenant_runtime');
  execute_id oid := to_regprocedure('saas_control.execute(uuid,bigint,text,jsonb,text,text)');
  baseline_memberships jsonb;
  memberships_after jsonb;
begin
  if current_user <> 'postgres' or session_user <> 'postgres' or current_database() <> 'postgres'
     or current_setting('server_version_num')::integer / 10000 <> 17
     or current_setting('session_replication_role') <> 'origin'
     or not exists (select from pg_roles where oid = operator_id and rolcanlogin
                    and not rolsuper and rolcreaterole and rolbypassrls) then
    raise exception 'TASK8_OVERVIEW_OPERATOR_PROFILE_MISMATCH';
  end if;

  stage := 'session';
  if session_input !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
    raise exception 'TASK8_OVERVIEW_TEST_SESSION_ID_REQUIRED';
  end if;
  session_id := session_input::uuid;
  select s.version, s.admin_user_id into session_version, admin_id
  from public.auth_sessions s join public.admin_users a on a.id = s.admin_user_id
  where s.id = session_id and s.principal_type = 'platform_admin' and a.is_active is true
    and s.tenant_id is null and s.property_id is null and s.staff_access_id is null
    and s.revoked_at is null and s.created_at >= clock_timestamp() - interval '5 minutes'
    and s.latest_access_expires_at > clock_timestamp() + interval '30 seconds'
    and s.refresh_expires_at > clock_timestamp() + interval '30 seconds';
  if not found then raise exception 'TASK8_OVERVIEW_FRESH_TEST_SESSION_REQUIRED'; end if;

  stage := 'baseline';
  select jsonb_agg(to_jsonb(m) order by m.roleid, m.member, m.grantor) into baseline_memberships
  from pg_auth_members m
  where m.roleid in (owner_id, runtime_id) or m.member in (owner_id, runtime_id);
  if jsonb_array_length(baseline_memberships) is distinct from 2
     or (select count(*) from pg_auth_members m where m.roleid in (owner_id, runtime_id)
          and m.member = operator_id and m.grantor = grantor_id
          and m.admin_option and not m.set_option and not m.inherit_option) <> 2
     or exists (select from pg_roles where oid in (owner_id, runtime_id) and
                 (rolsuper or rolbypassrls or rolcreaterole or rolcreatedb or rolreplication or rolinherit
                  or rolcanlogin is distinct from (oid = runtime_id)))
     or pg_has_role(operator_id, owner_id, 'SET') is distinct from false
     or pg_has_role(operator_id, runtime_id, 'SET') is distinct from false
     or pg_has_role(operator_id, owner_id, 'USAGE') is distinct from false
     or pg_has_role(operator_id, runtime_id, 'USAGE') is distinct from false then
    raise exception 'TASK8_OVERVIEW_MEMBERSHIP_PROFILE_MISMATCH';
  end if;

  if exists (
    select from (values
      ('saas_control.execute(uuid,bigint,text,jsonb,text,text)', 'a49edfff5c2e96bd5d4c05e080380c12', true),
      ('saas_control.authorize(uuid,bigint,text,uuid)', '6c78323fa05cc30f76b7d54f01aaa381', false),
      ('saas_control.fail(text)', '43bdf85c85f6007521a3037b9aacb12c', false),
      ('saas_control.digest(jsonb)', '3e013c8825af4f8fa8f3a04c7488daa4', false),
      ('saas_control.shape(jsonb,text[],text[])', '63b59488c16839bad95e76d240fb8872', false)
    ) expected(signature, fingerprint, security_definer)
    left join pg_proc p on p.oid = to_regprocedure(expected.signature)
    where p.proowner is distinct from owner_id or p.prosecdef is distinct from expected.security_definer
       or md5(replace(pg_get_functiondef(p.oid), E'\r\n', E'\n')) is distinct from expected.fingerprint
       or exists (select from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                  where a.grantee = 0 and a.privilege_type = 'EXECUTE')
  ) or has_function_privilege(runtime_id, execute_id, 'EXECUTE') is distinct from true then
    raise exception 'TASK8_OVERVIEW_ROUTINE_PROFILE_MISMATCH';
  end if;

  foreach relation in array array['saas_control.runtime_config'::regclass, 'saas_control.admin_grants'::regclass] loop
    if not exists (select from pg_class c where c.oid = relation and c.relkind = 'r'
                   and c.relowner = owner_id and c.relrowsecurity and c.relforcerowsecurity
                   and not c.relhasrules)
       or exists (select from pg_trigger t where t.tgrelid = relation and not t.tgisinternal) then
      raise exception 'TASK8_OVERVIEW_WRITE_SURFACE_MISMATCH';
    end if;
  end loop;
  if not exists (select from saas_control.runtime_config where singleton and not enabled
                 and not production_activation and provider_mode = 'mock_test')
     or (select count(*) from saas_control.runtime_config) <> 1
     or exists (select from saas_control.admin_grants)
     or exists (select from saas_control.tenant_lifecycle)
     or exists (select from saas_control.plan_versions)
     or exists (select from saas_control.contracts)
     or exists (select from saas_control.subscriptions)
     or exists (select from saas_control.invoices)
     or exists (select from saas_control.payment_evidence) then
    raise exception 'TASK8_OVERVIEW_OFF_BASELINE_REQUIRED';
  end if;

  begin
    stage := 'temporary_memberships';
    grant saas_control_owner to postgres with admin false, inherit false, set true granted by postgres;
    grant app_tenant_runtime to postgres with admin false, inherit false, set true granted by postgres;
    set local role app_tenant_runtime;

    stage := 'disabled_denial';
    begin
      perform saas_control.execute(session_id, session_version, 'overview', '{}'::jsonb);
      raise exception 'TASK8_OVERVIEW_DISABLED_DENIAL_MISSING';
    exception when sqlstate 'P0001' then
      if sqlerrm <> 'TASK8_DISABLED' then raise; end if;
    end;
    reset role;
    set local role saas_control_owner;
    stage := 'temporary_runtime';
    lock table saas_control.runtime_config, saas_control.admin_grants in share row exclusive mode;
    update saas_control.runtime_config set enabled = true where singleton and not enabled
      and not production_activation and provider_mode = 'mock_test';
    if not found or exists (select from saas_control.admin_grants) then
      raise exception 'TASK8_OVERVIEW_BASELINE_CHANGED';
    end if;

    reset role;
    set local role app_tenant_runtime;
    stage := 'no_grant_denial';
    begin
      perform saas_control.execute(session_id, session_version, 'overview', '{}'::jsonb);
      raise exception 'TASK8_OVERVIEW_NO_GRANT_DENIAL_MISSING';
    exception when sqlstate 'P0001' then
      if sqlerrm <> 'TASK8_GRANT_REQUIRED' then raise; end if;
    end;

    reset role;
    set local role saas_control_owner;
    stage := 'temporary_overview_grant';
    insert into saas_control.admin_grants(id, admin_user_id, action, expires_at, justification, created_at)
    values (gen_random_uuid(), admin_id, 'overview', clock_timestamp() + interval '5 minutes',
            'Task 8 rollback-only staging overview check', clock_timestamp());
    reset role;
    set local role app_tenant_runtime;

    stage := 'other_action_denial';
    begin
      perform saas_control.execute(session_id, session_version, 'tenants.list', '{}'::jsonb);
      raise exception 'TASK8_OVERVIEW_OTHER_ACTION_DENIAL_MISSING';
    exception when sqlstate 'P0001' then
      if sqlerrm <> 'TASK8_GRANT_REQUIRED' then raise; end if;
    end;
    stage := 'overview_projection';
    result := saas_control.execute(session_id, session_version, 'overview', '{}'::jsonb);
    if jsonb_typeof(result) is distinct from 'object'
       or not (result ?& array['tenantCount','managedTenantCount','draftCount','reviewCount','blockedCount',
                               'productionActivationEnabled','providerMode','notificationSendersEnabled'])
       or (select count(*) from jsonb_object_keys(result)) <> 8
       or jsonb_typeof(result->'tenantCount') is distinct from 'number'
       or result->'managedTenantCount' is distinct from '0'::jsonb
       or result->'draftCount' is distinct from '0'::jsonb
       or result->'reviewCount' is distinct from '0'::jsonb
       or result->'blockedCount' is distinct from '0'::jsonb
       or result->'productionActivationEnabled' is distinct from 'false'::jsonb
       or result->'providerMode' is distinct from '"mock_test"'::jsonb
       or result->'notificationSendersEnabled' is distinct from 'false'::jsonb then
      raise exception 'TASK8_OVERVIEW_PROJECTION_MISMATCH';
    end if;

    reset role;
    probe_complete := true;
    raise sqlstate 'P8T99' using message = 'TASK8_OVERVIEW_FORCE_ROLLBACK';
  exception when sqlstate 'P8T99' then
    if not probe_complete or sqlerrm <> 'TASK8_OVERVIEW_FORCE_ROLLBACK' then raise; end if;
  end;

  stage := 'restoration';
  select jsonb_agg(to_jsonb(m) order by m.roleid, m.member, m.grantor) into memberships_after
  from pg_auth_members m
  where m.roleid in (owner_id, runtime_id) or m.member in (owner_id, runtime_id);
  if current_user <> 'postgres' or memberships_after is distinct from baseline_memberships
     or pg_has_role(operator_id, owner_id, 'SET') is distinct from false
     or pg_has_role(operator_id, runtime_id, 'SET') is distinct from false
     or not exists (select from saas_control.runtime_config where singleton and not enabled
                    and not production_activation and provider_mode = 'mock_test')
     or (select count(*) from saas_control.runtime_config) <> 1
     or exists (select from saas_control.admin_grants) then
    raise exception 'TASK8_OVERVIEW_RESTORATION_MISMATCH';
  end if;
  perform set_config('saas.task8_overview_smoke', jsonb_build_object(
    'check', 'TASK8_STAGING_OVERVIEW_ROLLBACK_V1', 'result', 'PASS',
    'disabledDenied', true, 'noGrantDenied', true, 'otherActionDenied', true, 'overviewAllowed', true,
    'runtimeEnabledAfterProbe', false, 'adminGrantsAfterProbe', 0, 'roleMembershipsRestored', true
  )::text, true);
exception when others then
  -- Avoid returning the session identity, query values or business counts.
  raise exception 'TASK8_OVERVIEW_STOP stage=% sqlstate=% reason=%', stage, sqlstate,
    case when sqlstate = 'P0001' and sqlerrm ~ '^TASK8_OVERVIEW_[A-Z_]+$' then sqlerrm else 'CHECK_FAILED' end;
end
$task8_overview_smoke$;

select current_setting('saas.task8_overview_smoke')::jsonb as task8_result;
rollback;
