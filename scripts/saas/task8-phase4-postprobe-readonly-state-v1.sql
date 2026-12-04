-- Read-only post-probe catalog snapshot. No DDL or data access.
-- Before execution, manually confirm Supabase project bshkrtyrykaxaypzntzv,
-- branch main, badge PRODUCTION in the Dashboard.
begin isolation level repeatable read read only;
set local statement_timeout='30s';
set local search_path=pg_catalog;

select jsonb_build_object(
  'check','TASK8_PHASE4_POSTPROBE_READONLY_STATE_V1',
  'capturedAt',clock_timestamp(),
  'database',current_database(),
  'sessionRole',session_user,
  'currentRole',current_user,
  'serverMajor',current_setting('server_version_num')::integer/10000,
  'transactionReadOnly',current_setting('transaction_read_only'),
  'operatorAttributes',(select jsonb_build_object(
      'login',rolcanlogin,'superuser',rolsuper,'bypassRls',rolbypassrls,'createRole',rolcreaterole)
    from pg_roles where rolname=current_user),
  'manualProjectBinding','bshkrtyrykaxaypzntzv',
  'projectIdentityVerifiedBySql',false,
  'candidateNamespaces',(
    select jsonb_agg(jsonb_build_object(
      'schema',v.schema_name,
      'present',n.oid is not null,
      'owner',case when n.oid is null then null else pg_get_userbyid(n.nspowner) end,
      'classObjects',coalesce(o.class_objects,0),
      'tables',coalesce(o.tables,0),
      'routines',coalesce(r.routines,0)
    ) order by v.schema_name)
    from (values
      ('saas_provider_bootstrap_test'),
      ('saas_provider_dispatch_test'),
      ('saas_provider_review_test')
    ) as v(schema_name)
    left join pg_namespace n on n.nspname=v.schema_name
    left join lateral (
      select count(*) as class_objects,
        count(*) filter(where c.relkind in('r','p')) as tables
      from pg_class c where c.relnamespace=n.oid
    ) o on true
    left join lateral (
      select count(*) as routines from pg_proc p where p.pronamespace=n.oid
    ) r on true
  ),
  'postgresToControlOwnerMembership',(
    select coalesce(jsonb_agg(jsonb_build_object(
      'member',member.rolname,'role',granted.rolname,
      'adminOption',m.admin_option,'inheritOption',m.inherit_option,
      'setOption',m.set_option,'grantor',grantor.rolname
    ) order by grantor.rolname),'[]'::jsonb)
    from pg_auth_members m
    join pg_roles granted on granted.oid=m.roleid
    join pg_roles member on member.oid=m.member
    join pg_roles grantor on grantor.oid=m.grantor
    where granted.rolname='saas_control_owner' and member.rolname='postgres'
  )
) as task8_result;

commit;
