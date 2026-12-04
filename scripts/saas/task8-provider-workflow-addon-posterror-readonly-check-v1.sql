-- Catalog-only post-error check for the provider workflow profile probe.
-- No application rows, secrets, provider endpoints, or runtime settings are read or changed.
-- SQL cannot verify the Supabase project reference; manually confirm the dashboard target.
begin isolation level repeatable read read only;
set local lock_timeout='2s';
set local statement_timeout='10s';
set local search_path=pg_catalog,public;

with candidates(name) as (
 values ('saas_provider_bootstrap_test'),('saas_provider_dispatch_test'),('saas_provider_review_test')
)
select jsonb_build_object(
 'check','TASK8_PROVIDER_WORKFLOW_ADDON_POSTERROR_READONLY_V1',
 'capturedAt',clock_timestamp(),
 'database',current_database(),
 'operator',current_user,
 'sessionRole',session_user,
 'transactionReadOnly',current_setting('transaction_read_only'),
 'projectIdentityVerifiedBySql',false,
 'namespaces',coalesce(jsonb_agg(jsonb_build_object(
   'name',candidates.name,
   'present',n.oid is not null,
   'owner',case when n.oid is null then null else pg_get_userbyid(n.nspowner) end,
   'relations',case when n.oid is null then 0 else
     (select count(*) from pg_class r where r.relnamespace=n.oid and r.relkind in ('r','p','v','m','f')) end,
   'routines',case when n.oid is null then 0 else
     (select count(*) from pg_proc p where p.pronamespace=n.oid) end
  ) order by candidates.name),'[]'::jsonb)
) as task8_result
from candidates
left join pg_namespace n on n.nspname=candidates.name;

rollback;
