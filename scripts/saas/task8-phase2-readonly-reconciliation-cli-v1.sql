-- Single-statement alternative for B4 after SQL Editor transaction-mode mismatch.
-- Operator-run only with `supabase db query --read-only --remote=<project-ref> -f <this-file> -o json`.
-- Confirm the CLI Target line resolves to project bshkrtyrykaxaypzntzv / main / PRODUCTION.
-- This file is one WITH/SELECT statement: no BEGIN, COMMIT, ROLLBACK, DDL, or DML.
-- It returns one consistent statement snapshot; the hosted CLI read_only mode enforces read-only.
-- Stop if the CLI rejects the file, target differs, or transactionReadOnly is not `on`.
with
session_profile as (
  select jsonb_build_object(
    'check','TASK8_PHASE2_READONLY_RECONCILIATION_V1',
    'capturedAt',clock_timestamp(),
    'database',current_database(),
    'operator',current_user,
    'sessionRole',session_user,
    'serverMajor',current_setting('server_version_num')::integer/10000,
    'transactionReadOnly',current_setting('transaction_read_only'),
    'projectIdentityVerifiedBySql',false
  ) as result
),
catalog_profile as (
  with expected(name,acceptedState) as (
    values
      ('saas_control','accepted-core'),
      ('saas_billing_test','accepted-provider-checkpoint-20'),
      ('saas_billing_projection_test','accepted-extension-checkpoint-25'),
      ('saas_domains_test','accepted-extension-checkpoint-25'),
      ('saas_domain_dispatch_test','accepted-operations-addon'),
      ('saas_provider_recovery_test','accepted-operations-addon'),
      ('saas_provider_bootstrap_test','uninstalled-profile-probe-candidate'),
      ('saas_provider_dispatch_test','uninstalled-profile-probe-candidate'),
      ('saas_provider_review_test','uninstalled-profile-probe-candidate'),
      ('saas_domain_publication_test','no-accepted-target-install-receipt')
  ), schemas as (
    select e.name,e.acceptedState,n.oid,n.nspowner,n.nspacl
    from expected e left join pg_namespace n on n.nspname=e.name
  ), relation_profiles as (
    select s.name,c.relname,c.relkind,c.relowner,c.relacl,c.relrowsecurity,c.relforcerowsecurity
    from schemas s join pg_class c on c.relnamespace=s.oid
    where c.relkind in ('r','p','v','m','f')
  ), routine_profiles as (
    select s.name,p.oid,p.proname,pg_get_function_identity_arguments(p.oid) as identityArguments,
      p.prorettype::regtype::text as returnType,p.proowner,p.proacl,p.prosecdef,p.provolatile,p.proconfig
    from schemas s join pg_proc p on p.pronamespace=s.oid
  )
  select jsonb_build_object(
    'check','TASK8_PHASE2_CATALOG_PROFILE_V1',
    'schemas',coalesce((select jsonb_agg(jsonb_build_object(
      'name',s.name,'acceptedState',s.acceptedState,'present',s.oid is not null,
      'owner',case when s.oid is null then null else pg_get_userbyid(s.nspowner) end,
      'acl',case when s.oid is null then null else s.nspacl::text end,
      'relationCount',(select count(*) from relation_profiles r where r.name=s.name),
      'routineCount',(select count(*) from routine_profiles f where f.name=s.name)
    ) order by s.name) from schemas s),'[]'::jsonb),
    'relations',coalesce((select jsonb_agg(jsonb_build_object(
      'schema',r.name,'name',r.relname,'kind',r.relkind,'owner',pg_get_userbyid(r.relowner),
      'acl',r.relacl::text,'rls',r.relrowsecurity,'forceRls',r.relforcerowsecurity
    ) order by r.name,r.relname) from relation_profiles r),'[]'::jsonb),
    'routines',coalesce((select jsonb_agg(jsonb_build_object(
      'schema',f.name,'name',f.proname,'arguments',f.identityArguments,'returns',f.returnType,
      'owner',pg_get_userbyid(f.proowner),'acl',f.proacl::text,'securityDefiner',f.prosecdef,
      'volatility',f.provolatile,'configuration',f.proconfig
    ) order by f.name,f.proname,f.identityArguments) from routine_profiles f),'[]'::jsonb)
  ) as result
),
settings_profile as (
  select jsonb_build_object(
    'check','TASK8_PHASE2_SETTINGS_AND_DATA_PRESENCE_V1',
    'settings',jsonb_build_array(
      (select jsonb_build_object('relation','saas_control.runtime_config','rows',count(*),
        'enabled',bool_or(enabled),'productionActivation',bool_or(production_activation),
        'providerMode',max(provider_mode)) from saas_control.runtime_config),
      (select jsonb_build_object('relation','saas_billing_test.settings','rows',count(*),
        'enabled',bool_or(enabled),'mode',max(mode),'productionActivation',bool_or(production_activation)) from saas_billing_test.settings),
      (select jsonb_build_object('relation','saas_billing_projection_test.settings','rows',count(*),
        'enabled',bool_or(enabled),'mode',max(mode),'productionActivation',bool_or(production_activation)) from saas_billing_projection_test.settings),
      (select jsonb_build_object('relation','saas_domains_test.settings','rows',count(*),
        'enabled',bool_or(enabled),'mode',max(mode),'productionActivation',bool_or(production_activation),
        'ingressConfigured',bool_or(expected_ingress is not null),
        'manifestConfigured',bool_or(expected_manifest_sha256 is not null),
        'configurationRevision',max(configuration_revision)) from saas_domains_test.settings),
      (select jsonb_build_object('relation','saas_domain_dispatch_test.settings','rows',count(*),
        'enabled',bool_or(enabled),'mode',max(mode),'productionActivation',bool_or(production_activation)) from saas_domain_dispatch_test.settings),
      (select jsonb_build_object('relation','saas_provider_recovery_test.settings','rows',count(*),
        'enabled',bool_or(enabled),'mode',max(mode),'productionActivation',bool_or(production_activation)) from saas_provider_recovery_test.settings)
    ),
    'acceptedDataPresence',jsonb_build_object(
      'saas_control',jsonb_build_object(
        'admin_grants',exists(select from saas_control.admin_grants limit 1),
        'tenant_lifecycle',exists(select from saas_control.tenant_lifecycle limit 1),
        'plan_versions',exists(select from saas_control.plan_versions limit 1),
        'contracts',exists(select from saas_control.contracts limit 1),
        'subscriptions',exists(select from saas_control.subscriptions limit 1),
        'invoices',exists(select from saas_control.invoices limit 1),
        'payment_evidence',exists(select from saas_control.payment_evidence limit 1)),
      'saas_billing_test',jsonb_build_object(
        'bindings',exists(select from saas_billing_test.bindings limit 1),
        'plan_mappings',exists(select from saas_billing_test.plan_mappings limit 1),
        'proofs',exists(select from saas_billing_test.proofs limit 1),
        'intents',exists(select from saas_billing_test.intents limit 1),
        'inbox',exists(select from saas_billing_test.inbox limit 1),
        'evidence',exists(select from saas_billing_test.evidence limit 1),
        'audit',exists(select from saas_billing_test.audit limit 1)),
      'saas_billing_projection_test',jsonb_build_object(
        'proofs',exists(select from saas_billing_projection_test.proofs limit 1),
        'schedules',exists(select from saas_billing_projection_test.schedules limit 1),
        'captures',exists(select from saas_billing_projection_test.captures limit 1),
        'periods',exists(select from saas_billing_projection_test.periods limit 1),
        'holds',exists(select from saas_billing_projection_test.holds limit 1),
        'audit',exists(select from saas_billing_projection_test.audit limit 1)),
      'saas_domains_test',jsonb_build_object(
        'domain_revisions',exists(select from saas_domains_test.domain_revisions limit 1),
        'jobs',exists(select from saas_domains_test.jobs limit 1),
        'request_keys',exists(select from saas_domains_test.request_keys limit 1),
        'evidence',exists(select from saas_domains_test.evidence limit 1),
        'audit',exists(select from saas_domains_test.audit limit 1)),
      'saas_provider_recovery_test',jsonb_build_object(
        'proofs',exists(select from saas_provider_recovery_test.proofs limit 1),
        'requests',exists(select from saas_provider_recovery_test.requests limit 1),
        'decisions',exists(select from saas_provider_recovery_test.decisions limit 1),
        'hold_dispositions',exists(select from saas_provider_recovery_test.hold_dispositions limit 1),
        'audit',exists(select from saas_provider_recovery_test.audit limit 1))
    )
  ) as result
),
role_profile as (
  select jsonb_build_object(
    'check','TASK8_PHASE2_ROLE_PROFILE_V1',
    'roles',coalesce((select jsonb_agg(jsonb_build_object('name',rolname,'login',rolcanlogin,
      'inherit',rolinherit,'superuser',rolsuper,'bypassRls',rolbypassrls,'createRole',rolcreaterole,
      'createDb',rolcreatedb) order by rolname)
      from pg_roles where rolname in ('postgres','saas_control_owner','app_tenant_runtime')),'[]'::jsonb),
    'memberships',coalesce((select jsonb_agg(jsonb_build_object('role',r.rolname,'member',mbr.rolname,
      'grantor',g.rolname,'admin',m.admin_option,'inherit',m.inherit_option,'set',m.set_option)
      order by r.rolname,mbr.rolname,g.rolname)
      from pg_auth_members m join pg_roles r on r.oid=m.roleid
      join pg_roles mbr on mbr.oid=m.member join pg_roles g on g.oid=m.grantor
      where r.rolname in ('saas_control_owner','app_tenant_runtime','postgres')
         or mbr.rolname in ('saas_control_owner','app_tenant_runtime','postgres')),'[]'::jsonb),
    'currentRoleAccess',jsonb_build_object(
      'ownerSet',pg_has_role(current_user,'saas_control_owner','SET'),
      'ownerUsage',pg_has_role(current_user,'saas_control_owner','USAGE'),
      'runtimeSet',pg_has_role(current_user,'app_tenant_runtime','SET'),
      'runtimeUsage',pg_has_role(current_user,'app_tenant_runtime','USAGE'))
  ) as result
)
select jsonb_build_object(
  'check','TASK8_PHASE2_READONLY_RECONCILIATION_CLI_V1',
  'transactionReadOnly',current_setting('transaction_read_only'),
  'transactionIsolation',current_setting('transaction_isolation'),
  'checks',jsonb_build_array(
    session_profile.result,catalog_profile.result,settings_profile.result,role_profile.result
  )
) as task8_result
from session_profile,catalog_profile,settings_profile,role_profile;
