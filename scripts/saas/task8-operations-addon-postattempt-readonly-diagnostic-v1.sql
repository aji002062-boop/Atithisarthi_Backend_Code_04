-- Read-only post-attempt catalog inventory. Manually select the isolated TEST project first.
begin isolation level repeatable read read only;
set local statement_timeout = '10s';
set local search_path = pg_catalog, public;

select jsonb_build_object(
  'check', 'TASK8_OPERATIONS_ADDON_POSTATTEMPT_READONLY_V1',
  'capturedAt', current_timestamp,
  'manualProjectBinding', 'bshkrtyrykaxaypzntzv',
  'projectIdentityVerifiedBySql', false,
  'database', current_database(),
  'operator', current_user,
  'sessionUser', session_user,
  'transactionReadOnly', current_setting('transaction_read_only'),
  'transactionIsolation', current_setting('transaction_isolation'),
  'settingsRelations', coalesce((
    select jsonb_agg(
      jsonb_build_object(
        'schema', n.nspname,
        'table', c.relname,
        'owner', r.rolname,
        'rowSecurity', c.relrowsecurity,
        'forceRowSecurity', c.relforcerowsecurity,
        'aclFingerprint', md5(coalesce(c.relacl::text, ''))
      ) order by n.nspname
    )
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    join pg_roles r on r.oid = c.relowner
    where n.nspname in (
      'saas_control', 'saas_billing_test', 'saas_billing_projection_test',
      'saas_domains_test', 'saas_domain_dispatch_test', 'saas_provider_recovery_test'
    )
      and c.relname = 'settings'
      and c.relkind = 'r'
  ), '[]'::jsonb),
  'operationsNamespaces', (
    select jsonb_object_agg(
      s.schema_name,
      jsonb_build_object(
        'present', n.oid is not null,
        'owner', owner_role.rolname,
        'tableCount', (
          select count(*)
          from pg_class c
          where c.relnamespace = n.oid and c.relkind in ('r', 'p')
        ),
        'tables', coalesce((
          select jsonb_agg(
            jsonb_build_object(
              'name', c.relname,
              'owner', r.rolname,
              'rowSecurity', c.relrowsecurity,
              'forceRowSecurity', c.relforcerowsecurity,
              'aclFingerprint', md5(coalesce(c.relacl::text, ''))
            ) order by c.relname
          )
          from pg_class c
          join pg_roles r on r.oid = c.relowner
          where c.relnamespace = n.oid and c.relkind in ('r', 'p')
        ), '[]'::jsonb),
        'routineCount', (
          select count(*)
          from pg_proc p
          where p.pronamespace = n.oid and p.prokind in ('f', 'p')
        ),
        'routines', coalesce((
          select jsonb_agg(
            jsonb_build_object(
              'identity', p.oid::regprocedure::text,
              'owner', r.rolname,
              'securityDefiner', p.prosecdef,
              'aclFingerprint', md5(coalesce(p.proacl::text, ''))
            ) order by p.proname, p.oid
          )
          from pg_proc p
          join pg_roles r on r.oid = p.proowner
          where p.pronamespace = n.oid and p.prokind in ('f', 'p')
        ), '[]'::jsonb),
        'foreignKeyCount', (
          select count(*)
          from pg_constraint c
          where c.connamespace = n.oid and c.contype = 'f'
        )
      )
    )
    from (values
      ('saas_domain_dispatch_test'),
      ('saas_provider_recovery_test')
    ) as s(schema_name)
    left join pg_namespace n on n.nspname = s.schema_name
    left join pg_roles owner_role on owner_role.oid = n.nspowner
  ),
  'postgresMemberships', coalesce((
    select jsonb_agg(
      jsonb_build_object(
        'role', role_name.rolname,
        'member', member_name.rolname,
        'grantor', grantor_name.rolname,
        'admin', m.admin_option,
        'inherit', m.inherit_option,
        'set', m.set_option
      ) order by role_name.rolname, grantor_name.rolname
    )
    from pg_auth_members m
    join pg_roles role_name on role_name.oid = m.roleid
    join pg_roles member_name on member_name.oid = m.member
    join pg_roles grantor_name on grantor_name.oid = m.grantor
    where member_name.rolname = 'postgres'
      and role_name.rolname in ('saas_control_owner', 'app_tenant_runtime')
  ), '[]'::jsonb),
  'targetInstallationPerformedByThisQuery', false
) as task8_result;

commit;
