-- Read-only diagnostic for a prerequisite of CREATE SCHEMA.
-- Does not test CREATE SCHEMA by attempting DDL.
-- Before execution, manually confirm Supabase project bshkrtyrykaxaypzntzv,
-- branch main, badge PRODUCTION in the Dashboard.
begin isolation level repeatable read read only;
set local statement_timeout='30s';
set local search_path=pg_catalog;

select jsonb_build_object(
  'check','TASK8_PHASE4_POSTPROBE_CREATE_PRIVILEGE_CHECK_V1',
  'capturedAt',clock_timestamp(),
  'database',current_database(),
  'sessionRole',session_user,
  'currentRole',current_user,
  'serverMajor',current_setting('server_version_num')::integer/10000,
  'transactionReadOnly',current_setting('transaction_read_only'),
  'projectRef','bshkrtyrykaxaypzntzv',
  'projectIdentityVerifiedBySql',false,
  'roleAttributes',(select jsonb_build_object(
      'login',rolcanlogin,
      'superuser',rolsuper,
      'createDb',rolcreatedb,
      'createRole',rolcreaterole,
      'bypassRls',rolbypassrls)
    from pg_roles where rolname=current_user),
  'databaseCreatePrivilege',has_database_privilege(current_user,current_database(),'CREATE'),
  'candidateNamespaces',(
    select jsonb_agg(jsonb_build_object(
      'schema',v.schema_name,
      'present',n.oid is not null,
      'owner',case when n.oid is null then null else pg_get_userbyid(n.nspowner) end)
      order by v.schema_name)
    from (values
      ('saas_provider_bootstrap_test'),
      ('saas_provider_dispatch_test'),
      ('saas_provider_review_test')
    ) as v(schema_name)
    left join pg_namespace n on n.nspname=v.schema_name
  )
) as task8_result;

commit;
