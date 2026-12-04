-- Operator-run Class B fingerprint capture for B6 package refresh.
-- Manually confirm Supabase project bshkrtyrykaxaypzntzv, branch main, badge PRODUCTION.
-- Run the entire file once as postgres. No DDL/DML; one SELECT is inside a read-only RR transaction.
-- installation_state() is called only when its current body fingerprint and ACL profile match accepted source guards.
-- Stop on any error, guard failure, transactionReadOnly != on, or transactionIsolation != repeatable read.
begin isolation level repeatable read read only;

with function_guards as (
  select
    (select count(*) = 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace join pg_language l on l.oid=p.prolang
      where n.nspname='saas_billing_test' and p.proname='installation_state' and p.pronargs=0 and p.pronargdefaults=0
       and p.prokind='f' and not p.proretset and p.provariadic=0 and p.prorettype='pg_catalog.jsonb'::regtype
       and p.proowner='saas_control_owner'::regrole and p.prosecdef and p.provolatile='s' and l.lanname='plpgsql'
       and p.probin is null and p.prosupport=0 and p.proconfig=array['search_path=pg_catalog']
       and md5(replace(p.prosrc,E'\r\n',E'\n'))='cc871325cd0d64fc736dbfeaff9c3d22'
       and not exists(select from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
         where a.grantee not in('saas_control_owner'::regrole,'postgres'::regrole)
            or a.privilege_type<>'EXECUTE' or a.is_grantable)
       and has_function_privilege('postgres',p.oid,'EXECUTE')) as provider_function_ok,
    (select count(*) = 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace join pg_language l on l.oid=p.prolang
      where n.nspname='saas_billing_projection_test' and p.proname='installation_state' and p.pronargs=0 and p.pronargdefaults=0
       and p.prokind='f' and not p.proretset and p.provariadic=0 and p.prorettype='pg_catalog.jsonb'::regtype
       and p.proowner='saas_control_owner'::regrole and p.prosecdef and p.provolatile='s' and l.lanname='plpgsql'
       and p.probin is null and p.prosupport=0 and p.proconfig=array['search_path=pg_catalog']
       and md5(replace(p.prosrc,E'\r\n',E'\n'))='344211cbf217050ba1ba833bd5b813eb'
       and not exists(select from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
         where a.grantee not in('saas_control_owner'::regrole,'postgres'::regrole)
            or a.privilege_type<>'EXECUTE' or a.is_grantable)
       and has_function_privilege('postgres',p.oid,'EXECUTE')) as projection_function_ok,
    (select count(*) = 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace join pg_language l on l.oid=p.prolang
      where n.nspname='saas_domains_test' and p.proname='installation_state' and p.pronargs=0 and p.pronargdefaults=0
       and p.prokind='f' and not p.proretset and p.provariadic=0 and p.prorettype='pg_catalog.jsonb'::regtype
       and p.proowner='saas_control_owner'::regrole and p.prosecdef and p.provolatile='s' and l.lanname='plpgsql'
       and p.probin is null and p.prosupport=0 and p.proconfig=array['search_path=pg_catalog']
       and md5(replace(p.prosrc,E'\r\n',E'\n'))='d7c3089db40dc5a41288431047c39a1d'
       and not exists(select from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
         where a.grantee not in('saas_control_owner'::regrole,'postgres'::regrole)
            or a.privilege_type<>'EXECUTE' or a.is_grantable)
       and has_function_privilege('postgres',p.oid,'EXECUTE')) as domains_function_ok,
    (select count(*) = 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace join pg_language l on l.oid=p.prolang
      where n.nspname='saas_domain_dispatch_test' and p.proname='installation_state' and p.pronargs=0 and p.pronargdefaults=0
       and p.prokind='f' and not p.proretset and p.provariadic=0 and p.prorettype='pg_catalog.jsonb'::regtype
       and p.proowner='saas_control_owner'::regrole and p.prosecdef and p.provolatile='s' and l.lanname='plpgsql'
       and p.probin is null and p.prosupport=0 and p.proconfig=array['search_path=pg_catalog']
       and md5(replace(p.prosrc,E'\r\n',E'\n'))='c17231d9570763f1917a02df9bb23f2d'
       and not exists(select from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
         where a.grantee not in('saas_control_owner'::regrole,'postgres'::regrole)
            or a.privilege_type<>'EXECUTE' or a.is_grantable)
       and has_function_privilege('postgres',p.oid,'EXECUTE')) as dispatch_function_ok,
    (select count(*) = 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace join pg_language l on l.oid=p.prolang
      where n.nspname='saas_provider_recovery_test' and p.proname='installation_state' and p.pronargs=0 and p.pronargdefaults=0
       and p.prokind='f' and not p.proretset and p.provariadic=0 and p.prorettype='pg_catalog.jsonb'::regtype
       and p.proowner='saas_control_owner'::regrole and p.prosecdef and p.provolatile='s' and l.lanname='plpgsql'
       and p.probin is null and p.prosupport=0 and p.proconfig=array['search_path=pg_catalog']
       and md5(replace(p.prosrc,E'\r\n',E'\n'))='b0b31f6b2cf878fc39447ce24ae23d58'
       and not exists(select from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
         where a.grantee not in('saas_control_owner'::regrole,'postgres'::regrole)
            or a.privilege_type<>'EXECUTE' or a.is_grantable)
       and has_function_privilege('postgres',p.oid,'EXECUTE')) as recovery_function_ok
), guard_state as (
  select g.*,
    current_user='postgres' and session_user='postgres' and current_database()='postgres'
      and current_setting('server_version_num')::integer/10000=17
      and current_setting('transaction_read_only')='on'
      and current_setting('transaction_isolation')='repeatable read'
      and exists(select from pg_roles where rolname='postgres' and rolcanlogin and not rolsuper and rolbypassrls and rolcreaterole)
      and exists(select from pg_namespace where nspname='saas_billing_test' and nspowner='postgres'::regrole)
      and exists(select from pg_namespace where nspname='saas_billing_projection_test' and nspowner='postgres'::regrole)
      and exists(select from pg_namespace where nspname='saas_domains_test' and nspowner='postgres'::regrole)
      and exists(select from pg_namespace where nspname='saas_domain_dispatch_test' and nspowner='postgres'::regrole)
      and exists(select from pg_namespace where nspname='saas_provider_recovery_test' and nspowner='postgres'::regrole)
      and to_regnamespace('saas_provider_bootstrap_test') is null
      and to_regnamespace('saas_provider_dispatch_test') is null
      and to_regnamespace('saas_provider_review_test') is null as authority_and_namespace_ok
  from function_guards g
), checked as (
  select g.*,
    (g.authority_and_namespace_ok and g.provider_function_ok and g.projection_function_ok
      and g.domains_function_ok and g.dispatch_function_ok and g.recovery_function_ok) as all_guards_ok
  from guard_state g
), states as (
  select c.*,
    case when c.all_guards_ok then saas_billing_test.installation_state() end as provider_state,
    case when c.all_guards_ok then saas_billing_projection_test.installation_state() end as projection_state,
    case when c.all_guards_ok then saas_domains_test.installation_state() end as domains_state,
    case when c.all_guards_ok then saas_domain_dispatch_test.installation_state() end as dispatch_state,
    case when c.all_guards_ok then saas_provider_recovery_test.installation_state() end as recovery_state
  from checked c
)
select jsonb_build_object(
  'check','TASK8_PHASE4_PROVIDER_WORKFLOW_FINGERPRINT_CAPTURE_V1',
  'capturedAt',clock_timestamp(),
  'result',case when all_guards_ok then 'GUARDS_PASS' else 'GUARD_FAILURE' end,
  'database',current_database(),
  'operator',current_user,
  'sessionRole',session_user,
  'serverMajor',current_setting('server_version_num')::integer/10000,
  'transactionReadOnly',current_setting('transaction_read_only'),
  'transactionIsolation',current_setting('transaction_isolation'),
  'manualProjectBinding','bshkrtyrykaxaypzntzv',
  'projectIdentityVerifiedBySql',false,
  'sourceGuards',jsonb_build_object(
    'authorityAndNamespaces',authority_and_namespace_ok,
    'providerFunction',provider_function_ok,
    'projectionFunction',projection_function_ok,
    'domainsFunction',domains_function_ok,
    'dispatchFunction',dispatch_function_ok,
    'recoveryFunction',recovery_function_ok
  ),
  'acceptedFingerprintsExpected',jsonb_build_object(
    'projection','f6997408e5552afc4a661527ca23b751',
    'domains','a40ac10d292f94734c15fb1be939d820',
    'operationsDispatch','8d62ef8aaf6887b571d9154073b1e161',
    'operationsRecovery','96c5ffc7dfea9a7668f9668bd1d80e11'
  ),
  'currentStates',case when all_guards_ok then jsonb_build_object(
    'providerCheckpoint20',jsonb_build_object('settings',provider_state->'settings','counts',provider_state->'counts','coreFingerprint',provider_state->>'coreFingerprint'),
    'projection',jsonb_build_object('settings',projection_state->'settings','counts',projection_state->'counts','coreFingerprint',projection_state->>'coreFingerprint'),
    'domains',jsonb_build_object('settings',domains_state->'settings','counts',domains_state->'counts','coreFingerprint',domains_state->>'coreFingerprint'),
    'operationsDispatch',jsonb_build_object('settings',dispatch_state->'settings','counts',dispatch_state->'counts','coreFingerprint',dispatch_state->>'coreFingerprint'),
    'operationsRecovery',jsonb_build_object('settings',recovery_state->'settings','counts',recovery_state->'counts','coreFingerprint',recovery_state->>'coreFingerprint')
  ) else null end
)
from states;

rollback;
