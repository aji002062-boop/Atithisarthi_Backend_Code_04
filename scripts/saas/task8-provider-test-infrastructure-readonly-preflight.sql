-- TASK 8 / PROVIDER-TEST-PREFLIGHT-19. Confirm isolated TEST bshkrtyrykaxaypzntzv.
-- Read-only metadata and seven safety counts. No credentials, session IDs or row values.
begin isolation level repeatable read read only;
set local lock_timeout = '2s';
set local statement_timeout = '15s';
set local search_path = pg_catalog, public;

do $task8_provider_preflight$
begin
  if current_user <> 'postgres' or session_user <> 'postgres' or current_database() <> 'postgres'
     or current_setting('transaction_read_only') <> 'on' then
    raise exception 'TASK8_PROVIDER_PREFLIGHT_OPERATOR_MISMATCH';
  end if;
end
$task8_provider_preflight$;

select jsonb_build_object(
  'check', 'TASK8_PROVIDER_TEST_INFRASTRUCTURE_PREFLIGHT_V1',
  'capturedAt', current_timestamp,
  'transactionReadOnly', current_setting('transaction_read_only'),
  'serverMajor', current_setting('server_version_num')::integer / 10000,
  'operator', (select jsonb_build_object('role', current_user, 'sessionRole', session_user,
    'login', rolcanlogin, 'superuser', rolsuper, 'bypassRls', rolbypassrls, 'createRole', rolcreaterole,
    'databaseCreate', has_database_privilege(current_user, current_database(), 'CREATE')) from pg_roles where rolname = current_user),
  'runtimeConfig', (select jsonb_build_object('rows', count(*), 'enabled', bool_or(enabled),
    'productionActivation', bool_or(production_activation), 'providerMode', max(provider_mode)) from saas_control.runtime_config),
  'safetyCounts', jsonb_build_object(
    'adminGrants', (select count(*) from saas_control.admin_grants),
    'managedTenants', (select count(*) from saas_control.tenant_lifecycle),
    'planVersions', (select count(*) from saas_control.plan_versions),
    'contracts', (select count(*) from saas_control.contracts),
    'subscriptions', (select count(*) from saas_control.subscriptions),
    'invoices', (select count(*) from saas_control.invoices),
    'paymentEvidence', (select count(*) from saas_control.payment_evidence)),
  'roles', (select jsonb_agg(jsonb_build_object('name', rolname, 'login', rolcanlogin, 'inherit', rolinherit,
    'superuser', rolsuper, 'bypassRls', rolbypassrls, 'createRole', rolcreaterole, 'createDb', rolcreatedb,
    'replication', rolreplication) order by rolname) from pg_roles
    where rolname in ('saas_control_owner', 'app_tenant_runtime', 'supabase_admin', 'anon', 'authenticated', 'service_role')),
  'memberships', (select coalesce(jsonb_agg(jsonb_build_object('role', r.rolname, 'member', u.rolname,
    'grantor', g.rolname, 'admin', m.admin_option, 'inherit', m.inherit_option, 'set', m.set_option)
    order by r.rolname, u.rolname, g.rolname), '[]'::jsonb)
    from pg_auth_members m join pg_roles r on r.oid = m.roleid join pg_roles u on u.oid = m.member
    join pg_roles g on g.oid = m.grantor
    where r.rolname in ('saas_control_owner', 'app_tenant_runtime') or u.rolname in ('saas_control_owner', 'app_tenant_runtime')),
  'operatorRoleAccess', jsonb_build_object(
    'ownerSet', pg_has_role(current_user, 'saas_control_owner', 'SET'),
    'ownerUsage', pg_has_role(current_user, 'saas_control_owner', 'USAGE'),
    'runtimeSet', pg_has_role(current_user, 'app_tenant_runtime', 'SET'),
    'runtimeUsage', pg_has_role(current_user, 'app_tenant_runtime', 'USAGE')),
  'namespaces', (select jsonb_agg(jsonb_build_object('name', n.nspname, 'owner', r.rolname,
    'aclFingerprint', md5(n.nspacl::text)) order by n.nspname)
    from pg_namespace n join pg_roles r on r.oid = n.nspowner where n.nspname in ('public', 'saas_control', 'saas_billing_test')),
  'providerNamespacePresent', to_regnamespace('saas_billing_test') is not null,
  'providerObjects', (select coalesce(jsonb_agg(jsonb_build_object('name', c.relname, 'kind', c.relkind,
    'owner', r.rolname, 'rls', c.relrowsecurity, 'forceRls', c.relforcerowsecurity) order by c.relname), '[]'::jsonb)
    from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_roles r on r.oid = c.relowner
    where n.nspname = 'saas_billing_test'),
  'providerRoutines', (select coalesce(jsonb_agg(jsonb_build_object('name', p.proname,
    'arguments', pg_get_function_identity_arguments(p.oid), 'owner', r.rolname, 'definer', p.prosecdef,
    'fingerprintLf', md5(replace(pg_get_functiondef(p.oid), E'\r\n', E'\n'))) order by p.proname, p.oid), '[]'::jsonb)
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace join pg_roles r on r.oid = p.proowner
    where n.nspname = 'saas_billing_test' and p.prokind = 'f'),
  'canonicalRelations', (select jsonb_agg(jsonb_build_object('relation', c.oid::regclass::text,
    'owner', r.rolname, 'kind', c.relkind, 'rls', c.relrowsecurity, 'forceRls', c.relforcerowsecurity,
    'aclFingerprint', md5(c.relacl::text), 'rowSecurityActiveForOperator', row_security_active(c.oid)) order by c.oid::regclass::text)
    from pg_class c join pg_roles r on r.oid = c.relowner where c.oid in (
      'public.tenants'::regclass, 'public.hotels'::regclass, 'public.admin_users'::regclass, 'public.auth_sessions'::regclass,
      'saas_control.runtime_config'::regclass, 'saas_control.admin_grants'::regclass, 'saas_control.tenant_lifecycle'::regclass,
      'saas_control.plan_versions'::regclass, 'saas_control.contracts'::regclass, 'saas_control.subscriptions'::regclass,
      'saas_control.invoices'::regclass, 'saas_control.payment_evidence'::regclass, 'saas_control.audit_events'::regclass)),
  'controlRoutines', (select jsonb_agg(jsonb_build_object('name', p.proname,
    'arguments', pg_get_function_identity_arguments(p.oid), 'owner', r.rolname, 'definer', p.prosecdef,
    'fingerprintLf', md5(replace(pg_get_functiondef(p.oid), E'\r\n', E'\n')),
    'aclFingerprint', md5(p.proacl::text)) order by p.proname, p.oid)
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace join pg_roles r on r.oid = p.proowner
    where n.nspname = 'saas_control' and p.prokind = 'f'),
  'ownerDefaultAcls', (select coalesce(jsonb_agg(jsonb_build_object('role', r.rolname,
    'namespace', coalesce(n.nspname, 'GLOBAL'), 'objectType', d.defaclobjtype, 'fingerprint', md5(d.defaclacl::text),
    'grants', (select coalesce(jsonb_agg(jsonb_build_object('grantor', g.rolname,
      'grantee', coalesce(u.rolname, 'PUBLIC'), 'privilege', x.privilege_type, 'grantable', x.is_grantable)
      order by x.grantee, x.grantor, x.privilege_type), '[]'::jsonb)
      from aclexplode(d.defaclacl) x join pg_roles g on g.oid = x.grantor left join pg_roles u on u.oid = x.grantee))
    order by d.defaclnamespace, d.defaclobjtype), '[]'::jsonb)
    from pg_default_acl d join pg_roles r on r.oid = d.defaclrole left join pg_namespace n on n.oid = d.defaclnamespace
    where r.rolname = 'saas_control_owner'),
  'scope', 'CATALOG_METADATA_AND_SEVEN_SAFETY_COUNTS_ONLY'
) as task8_result;
commit;
