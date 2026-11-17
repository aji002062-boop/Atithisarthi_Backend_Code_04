-- TASK 8 / STAGING-ONBOARDING-16 V2. Confirm the isolated staging project in the dashboard.
-- Replace only the placeholder with adminUser.sessionId from a fresh hosted TEST /api/auth/me.
-- Run the whole file. The block rolls back its rows and role changes. ID sequences may advance.
begin;
set local lock_timeout = '2s';
set local statement_timeout = '30s';
set local search_path = pg_catalog, public;
set local row_security = on;

do $task8_onboarding_smoke$
declare
  expected_operator constant name := 'postgres';
  expected_grantor constant name := 'supabase_admin';
  expected_audit_owner constant name := 'postgres';
  session_input constant text := 'REPLACE_WITH_FRESH_TEST_SESSION_ID';
  session_id uuid;
  session_version bigint;
  admin_id bigint;
  result jsonb;
  stage text := 'operator';
  probe_complete boolean := false;
  rows_verified boolean := false;
  tenant_uuid uuid;
  property_bigint bigint;
  test_key text := 'task8-probe-' || replace(gen_random_uuid()::text, '-', '');
  audit_rows jsonb;
  private_before jsonb;
  private_after jsonb;
  relation regclass;
  operator_id oid := to_regrole(expected_operator);
  grantor_id oid := to_regrole(expected_grantor);
  owner_id oid := to_regrole('saas_control_owner');
  runtime_id oid := to_regrole('app_tenant_runtime');
  execute_id oid := to_regprocedure('saas_control.execute(uuid,bigint,text,jsonb,text,text)');
  baseline_memberships jsonb;
  memberships_after jsonb;
begin
  if current_user <> expected_operator or session_user <> expected_operator or current_database() <> 'postgres'
     or current_setting('server_version_num')::integer / 10000 <> 17
     or current_setting('session_replication_role') <> 'origin'
     or not exists (select from pg_roles where oid = operator_id and rolcanlogin
                    and not rolsuper and rolcreaterole and rolbypassrls) then
    raise exception 'TASK8_ONBOARDING_OPERATOR_PROFILE_MISMATCH';
  end if;

  stage := 'session';
  if session_input !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
    raise exception 'TASK8_ONBOARDING_TEST_SESSION_ID_REQUIRED';
  end if;
  session_id := session_input::uuid;
  select s.version, s.admin_user_id into session_version, admin_id
  from public.auth_sessions s join public.admin_users a on a.id = s.admin_user_id
  where s.id = session_id and s.principal_type = 'platform_admin' and a.is_active is true
    and s.tenant_id is null and s.property_id is null and s.staff_access_id is null
    and s.revoked_at is null and s.created_at >= clock_timestamp() - interval '5 minutes'
    and s.latest_access_expires_at > clock_timestamp() + interval '30 seconds'
    and s.refresh_expires_at > clock_timestamp() + interval '30 seconds';
  if not found then raise exception 'TASK8_ONBOARDING_FRESH_TEST_SESSION_REQUIRED'; end if;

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
    raise exception 'TASK8_ONBOARDING_MEMBERSHIP_PROFILE_MISMATCH';
  end if;

  if exists (
    select from (values
      ('saas_control.assert_unused_draft(uuid,bigint)', '9ae932fe0e7fe375aca54cf998d28f36', false),
      ('saas_control.authorize(uuid,bigint,text,uuid)', '6c78323fa05cc30f76b7d54f01aaa381', false),
      ('saas_control.can_use(uuid,bigint,uuid,bigint,text,text)', '82edd7411e7e11f6fc9a4a005549b3ff', true),
      ('saas_control.commercial_window_allowed(text,timestamp with time zone,timestamp with time zone,timestamp with time zone)', '0c371be5f136c58cac2fa588ce4ef41b', false),
      ('saas_control.consume_stepup(uuid,bigint,text,jsonb,text)', '391e6fd2895daeb4069726b67106b029', false),
      ('saas_control.digest(jsonb)', '3e013c8825af4f8fa8f3a04c7488daa4', false),
      ('saas_control.execute(uuid,bigint,text,jsonb,text,text)', 'a49edfff5c2e96bd5d4c05e080380c12', true),
      ('saas_control.fail(text)', '43bdf85c85f6007521a3037b9aacb12c', false),
      ('saas_control.immutable_plan()', '29cff1daf602deda084839d83e7f31a6', false),
      ('saas_control.immutable_record()', 'c13edcc788e90a5ba9e88c92bf7dc272', false),
      ('saas_control.issue_stepup(uuid,bigint,text,jsonb)', '84fd914dddaf0d5cdd59230ba83964f3', true),
      ('saas_control.plan_projection(saas_control.plan_versions)', '5c9a6242f36aefc8bb449cd9b12be0a8', false),
      ('saas_control.readiness(uuid)', 'a6e678bdf8cce5f8099bef81344cb3f9', false),
      ('saas_control.realize_step(uuid,bigint,text,jsonb)', 'd72b558e158d89cdd13cc1cbece4cf75', false),
      ('saas_control.register_owner(uuid,bigint,uuid,bigint,text,text,text,text,text)', '5be409da1f0e998dfe6e5f84d97ccd77', true),
      ('saas_control.resource_quota_guard()', 'd37d61becb1e9aa57d9fb3a566519dca', true),
      ('saas_control.sensitive(text)', '13d611fb556a8e2cbaccd00b71babcdd', false),
      ('saas_control.shape(jsonb,text[],text[])', '63b59488c16839bad95e76d240fb8872', false),
      ('saas_control.subscription_projection(uuid)', '72945ddcfa2258ffce0501615f433e7c', false),
      ('saas_control.tenant_projection(saas_control.tenant_lifecycle)', 'e04d388755455c1dc806866e73a78e64', false),
      ('saas_control.usage(uuid)', '2854d5edcf62ece257f98b6edf44db6f', false),
      ('saas_control.validate_step(text,text,jsonb)', '581595eb711b276c8297226d79cd6536', false)
    ) expected(signature, fingerprint, security_definer)
    left join pg_proc p on p.oid = to_regprocedure(expected.signature)
    where p.proowner is distinct from owner_id or p.prosecdef is distinct from expected.security_definer
       or md5(replace(pg_get_functiondef(p.oid), E'\r\n', E'\n')) is distinct from expected.fingerprint
       or exists (select from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                  where a.grantee = 0 and a.privilege_type = 'EXECUTE')
  ) or has_function_privilege(runtime_id, execute_id, 'EXECUTE') is distinct from true then
    raise exception 'TASK8_ONBOARDING_ROUTINE_PROFILE_MISMATCH';
  end if;

  foreach relation in array array['saas_control.runtime_config'::regclass, 'saas_control.admin_grants'::regclass] loop
    if not exists (select from pg_class c where c.oid = relation and c.relkind = 'r'
                   and c.relowner = owner_id and c.relrowsecurity and c.relforcerowsecurity
                   and not c.relhasrules)
       or exists (select from pg_trigger t where t.tgrelid = relation and not t.tgisinternal) then
      raise exception 'TASK8_ONBOARDING_WRITE_SURFACE_MISMATCH';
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
    raise exception 'TASK8_ONBOARDING_OFF_BASELINE_REQUIRED';
  end if;

  stage := 'repaired_profile';
  foreach relation in array array[
    'public.tenants'::regclass, 'public.hotels'::regclass,
    'public.hotel_ordering_settings'::regclass, 'public.hotel_ordering_settings_audit'::regclass,
    'saas_control.runtime_config'::regclass, 'saas_control.admin_grants'::regclass,
    'saas_control.tenant_lifecycle'::regclass, 'saas_control.onboarding_steps'::regclass,
    'saas_control.idempotency'::regclass, 'saas_control.audit_events'::regclass
  ] loop
    stage := 'relation_' || relation::text;
    if not exists (select from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.oid = relation and c.relkind = 'r' and c.relrowsecurity
        -- Installed acceptance 05 records tenants FORCE RLS false and the other nine tables true.
        and c.relforcerowsecurity = (relation <> 'public.tenants'::regclass)
        and not c.relhasrules and c.relowner = case when n.nspname = 'public'
          then to_regrole(expected_audit_owner)::oid else owner_id end) then
      raise exception 'TASK8_ONBOARDING_RELATION_PROFILE_MISMATCH';
    end if;
  end loop;
  stage := 'repaired_profile';
  if not has_column_privilege(owner_id, 'public.hotel_ordering_settings', 'cash_on_delivery_enabled', 'SELECT')
     or has_table_privilege(owner_id, 'public.hotel_ordering_settings', 'SELECT')
     or has_any_column_privilege(owner_id, 'public.hotel_ordering_settings_audit', 'INSERT') then
    raise exception 'TASK8_ONBOARDING_REPAIRED_PROFILE_REQUIRED';
  end if;
  if exists (select from (values
      ('public.audit_hotel_ordering_settings_change()', 'da22abac75e5e31380566a47a30331a8'),
      ('public.task3c_apply_canonical_owner()', '4506d28ab5f20ce93d8418aa93570d85')
    ) expected(signature, fingerprint)
    left join pg_proc p on p.oid = to_regprocedure(expected.signature)
    where p.proowner is distinct from to_regrole(expected_audit_owner)::oid
       or p.prosecdef is distinct from true
       or md5(replace(pg_get_functiondef(p.oid), E'\r\n', E'\n')) is distinct from expected.fingerprint) then
    raise exception 'TASK8_ONBOARDING_AUDIT_ROUTINE_MISMATCH';
  end if;
  if (select count(*) from pg_trigger where not tgisinternal and tgrelid in (
        'public.tenants'::regclass, 'public.hotels'::regclass, 'public.hotel_ordering_settings'::regclass,
        'public.hotel_ordering_settings_audit'::regclass, 'saas_control.runtime_config'::regclass,
        'saas_control.admin_grants'::regclass, 'saas_control.tenant_lifecycle'::regclass,
        'saas_control.onboarding_steps'::regclass, 'saas_control.idempotency'::regclass,
        'saas_control.audit_events'::regclass)) <> 6
     or exists (select from (values
        ('public.hotels','task8_resource_quota','06edb31f6cabb9c618f3500fbd9a2568'),
        ('public.hotel_ordering_settings','task3c_owner_trg_7147e88a9ed1','aa325550c804beb3853d7c3c5cde0fa8'),
        ('public.hotel_ordering_settings','trg_audit_hotel_ordering_settings','74da768ef625c32ed84b4ffd3b3dd853'),
        ('public.hotel_ordering_settings_audit','task3c_owner_trg_1c659234838a','c31b6a9ea5c4d9c83b0780537b0d9c2e'),
        ('saas_control.audit_events','task8_audit_immutable','107f56e0b783910f81f54d9337c83eed'),
        ('saas_control.idempotency','task8_idempotency_immutable','a99b4ffd4b5299ce23919579d7a2c00b')
      ) expected(relation, trigger_name, fingerprint)
      left join pg_trigger t on t.tgrelid = to_regclass(expected.relation) and t.tgname = expected.trigger_name
      where t.tgenabled is distinct from 'O'::"char" or md5(pg_get_triggerdef(t.oid, true)) is distinct from expected.fingerprint) then
    raise exception 'TASK8_ONBOARDING_TRIGGER_PROFILE_MISMATCH';
  end if;

  begin
    stage := 'temporary_memberships';
    execute format('grant saas_control_owner to %I with admin false, inherit false, set true granted by %I', expected_operator, expected_operator);
    execute format('grant app_tenant_runtime to %I with admin false, inherit false, set true granted by %I', expected_operator, expected_operator);
    set local role saas_control_owner;
    select jsonb_build_object(
        'runtime', (select jsonb_agg(to_jsonb(c) order by singleton) from saas_control.runtime_config c),
        'grants', (select count(*) from saas_control.admin_grants),
        'lifecycle', (select count(*) from saas_control.tenant_lifecycle),
        'steps', (select count(*) from saas_control.onboarding_steps),
        'events', (select count(*) from saas_control.audit_events),
        'idempotency', (select count(*) from saas_control.idempotency)) into private_before;
    reset role;

    begin
      stage := 'temporary_runtime';
      set local role saas_control_owner;
      lock table saas_control.runtime_config, saas_control.admin_grants in share row exclusive mode;
      if exists (select from saas_control.admin_grants) or exists (select from saas_control.tenant_lifecycle) then
        raise exception 'TASK8_ONBOARDING_BASELINE_CHANGED';
      end if;
      update saas_control.runtime_config set enabled = true
        where singleton and not enabled and not production_activation and provider_mode = 'mock_test';
      if not found then raise exception 'TASK8_ONBOARDING_OFF_BASELINE_REQUIRED'; end if;
      insert into saas_control.admin_grants(admin_user_id, action, expires_at, justification)
      values (admin_id, 'tenants.create', clock_timestamp() + interval '5 minutes', 'Task 8 rollback-only onboarding create check');
      reset role;
      set local role app_tenant_runtime;

      stage := 'create_inactive_draft';
      result := saas_control.execute(session_id, session_version, 'tenants.create',
        jsonb_build_object('tenantKey', test_key, 'displayName', 'Task 8 temporary onboarding probe',
          'businessType', 'hotel', 'property', jsonb_build_object('slug', test_key, 'name', 'Task 8 temporary onboarding probe')),
        test_key || ':create');
      tenant_uuid := (result->>'tenantId')::uuid;
      property_bigint := (result->>'propertyId')::bigint;
      if tenant_uuid is null or property_bigint is null or result->'publicGoLiveEnabled' is distinct from 'false'::jsonb
         or result->>'state' is distinct from 'draft' or result->'revision' is distinct from '0'::jsonb then
        raise exception 'TASK8_ONBOARDING_CREATE_RESULT_MISMATCH';
      end if;
      reset role;
      set local role saas_control_owner;
      insert into saas_control.admin_grants(admin_user_id, action, tenant_id, expires_at, justification)
      values (admin_id, 'onboarding.save', tenant_uuid, clock_timestamp() + interval '5 minutes',
              'Task 8 rollback-only scoped onboarding save check');
      reset role;
      set local role app_tenant_runtime;

      stage := 'save_offline';
      result := saas_control.execute(session_id, session_version, 'onboarding.save',
        jsonb_build_object('tenantId', tenant_uuid, 'step', 'payments', 'revision', 0,
          'values', jsonb_build_object('mode', 'offline', 'reviewed', true)), test_key || ':offline');
      if result->'revision' is distinct from '1'::jsonb then raise exception 'TASK8_ONBOARDING_OFFLINE_REVISION_MISMATCH'; end if;

      stage := 'save_cod';
      result := saas_control.execute(session_id, session_version, 'onboarding.save',
        jsonb_build_object('tenantId', tenant_uuid, 'step', 'payments', 'revision', 1,
          'values', jsonb_build_object('mode', 'cod', 'reviewed', true)), test_key || ':cod');
      if result->'revision' is distinct from '2'::jsonb then raise exception 'TASK8_ONBOARDING_COD_REVISION_MISMATCH'; end if;
      reset role;

      stage := 'audit_verification';
      if not exists (select from public.hotels where id = property_bigint and tenant_id = tenant_uuid
                     and slug = test_key and not is_active)
         or (select count(*) from public.hotel_ordering_settings where tenant_id = tenant_uuid and property_id = property_bigint) <> 1
         or not exists (select from public.hotel_ordering_settings where tenant_id = tenant_uuid and property_id = property_bigint
                        and hotel_slug = test_key and cash_on_delivery_enabled and not customer_ordering_enabled
                        and not staff_ordering_enabled and not whatsapp_ordering_enabled
                        and not manual_upi_payment_enabled and not secure_online_payment_enabled and enforce_table_master) then
        raise exception 'TASK8_ONBOARDING_SAFE_SETTINGS_MISMATCH';
      end if;
      select jsonb_agg(jsonb_build_object('action', action, 'actor', changed_by,
        'tenant', tenant_id = tenant_uuid, 'property', property_id = property_bigint,
        'oldCod', old_values->'cash_on_delivery_enabled', 'newCod', new_values->'cash_on_delivery_enabled',
        'safeNewValues', new_values @> '{"customer_ordering_enabled":false,"staff_ordering_enabled":false,"whatsapp_ordering_enabled":false,"manual_upi_payment_enabled":false,"secure_online_payment_enabled":false}'::jsonb)
        order by id) into audit_rows
      from public.hotel_ordering_settings_audit where hotel_slug = test_key;
      if audit_rows is distinct from jsonb_build_array(
        jsonb_build_object('action','INSERT','actor',expected_audit_owner,'tenant',true,'property',true,'oldCod',null,'newCod',false,'safeNewValues',true),
        jsonb_build_object('action','UPDATE','actor',expected_audit_owner,'tenant',true,'property',true,'oldCod',false,'newCod',true,'safeNewValues',true)) then
        raise exception 'TASK8_ONBOARDING_CANONICAL_AUDIT_MISMATCH';
      end if;
      rows_verified := true;
      raise sqlstate 'P8T98' using message = 'TASK8_ONBOARDING_ROLL_BACK_ROWS';
    exception when sqlstate 'P8T98' then
      if not rows_verified or sqlerrm <> 'TASK8_ONBOARDING_ROLL_BACK_ROWS' then raise; end if;
    end;

    stage := 'row_restoration';
    reset role;
    if exists (select from public.tenants where id = tenant_uuid or tenant_key = test_key)
       or exists (select from public.hotels where id = property_bigint or slug = test_key)
       or exists (select from public.hotel_ordering_settings where hotel_slug = test_key)
       or exists (select from public.hotel_ordering_settings_audit where hotel_slug = test_key) then
      raise exception 'TASK8_ONBOARDING_PUBLIC_ROWS_REMAIN';
    end if;
    set local role saas_control_owner;
    select jsonb_build_object(
        'runtime', (select jsonb_agg(to_jsonb(c) order by singleton) from saas_control.runtime_config c),
        'grants', (select count(*) from saas_control.admin_grants),
        'lifecycle', (select count(*) from saas_control.tenant_lifecycle),
        'steps', (select count(*) from saas_control.onboarding_steps),
        'events', (select count(*) from saas_control.audit_events),
        'idempotency', (select count(*) from saas_control.idempotency)) into private_after;
    if private_after is distinct from private_before
       or exists (select from saas_control.onboarding_steps where tenant_id = tenant_uuid)
       or exists (select from saas_control.idempotency where actor_id = admin_id and key like test_key || ':%')
       or exists (select from saas_control.audit_events where tenant_id = tenant_uuid) then
      raise exception 'TASK8_ONBOARDING_PRIVATE_ROWS_REMAIN';
    end if;
    reset role;
    probe_complete := true;
    raise sqlstate 'P8T99' using message = 'TASK8_ONBOARDING_ROLL_BACK_MEMBERSHIPS';
  exception when sqlstate 'P8T99' then
    if not probe_complete or sqlerrm <> 'TASK8_ONBOARDING_ROLL_BACK_MEMBERSHIPS' then raise; end if;
  end;

  stage := 'restoration';
  select jsonb_agg(to_jsonb(m) order by m.roleid, m.member, m.grantor) into memberships_after
  from pg_auth_members m
  where m.roleid in (owner_id, runtime_id) or m.member in (owner_id, runtime_id);
  if current_user <> expected_operator or memberships_after is distinct from baseline_memberships
     or pg_has_role(operator_id, owner_id, 'SET') is distinct from false
     or pg_has_role(operator_id, runtime_id, 'SET') is distinct from false
     or not exists (select from saas_control.runtime_config where singleton and not enabled
                    and not production_activation and provider_mode = 'mock_test')
     or (select count(*) from saas_control.runtime_config) <> 1
     or exists (select from saas_control.admin_grants)
     or exists (select from saas_control.tenant_lifecycle) then
    raise exception 'TASK8_ONBOARDING_RESTORATION_MISMATCH';
  end if;
  perform set_config('saas.task8_onboarding_smoke', jsonb_build_object(
    'check', 'TASK8_STAGING_ONBOARDING_ROLLBACK_V2', 'result', 'PASS',
    'inactiveDraftCreated', true, 'offlineSaved', true, 'codUpdated', true,
    'canonicalAuditInsertAndUpdate', true, 'publicOrderingAndOnlinePaymentsOff', true,
    'generatedRowsRolledBack', true, 'roleMembershipsRestored', true,
    'runtimeEnabledAfterProbe', false, 'adminGrantsAfterProbe', 0, 'managedTenantsAfterProbe', 0,
    'sequenceValuesMayAdvance', true
  )::text, true);
exception when others then
  raise exception 'TASK8_ONBOARDING_STOP stage=% sqlstate=% reason=%', stage, sqlstate,
    case when sqlstate = 'P0001' and sqlerrm ~ '^TASK8_ONBOARDING_[A-Z_]+$' then sqlerrm else 'CHECK_FAILED' end;
end
$task8_onboarding_smoke$;

select current_setting('saas.task8_onboarding_smoke')::jsonb as task8_result;
rollback;

