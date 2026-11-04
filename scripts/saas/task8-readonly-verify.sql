-- Task 8 candidate post-install metadata verification. READ ONLY.
begin isolation level repeatable read read only;
set local lock_timeout='2s';
set local statement_timeout='30s';
select 'private_relation' section,n.nspname||'.'||c.relname object_identity,
 jsonb_build_object('rls',c.relrowsecurity,'forceRls',c.relforcerowsecurity,'owner',pg_get_userbyid(c.relowner),
 'runtimeSelect',has_table_privilege('app_tenant_runtime',c.oid,'SELECT'),
 'runtimeInsert',has_table_privilege('app_tenant_runtime',c.oid,'INSERT'),
 'anonSelect',has_table_privilege('anon',c.oid,'SELECT'),
 'authenticatedSelect',has_table_privilege('authenticated',c.oid,'SELECT'),
 'serviceSelect',has_table_privilege('service_role',c.oid,'SELECT')) details
from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='saas_control' and c.relkind='r' order by c.relname;
select 'routine' section,p.oid::regprocedure::text object_identity,
 jsonb_build_object('owner',pg_get_userbyid(p.proowner),'securityDefiner',p.prosecdef,'settings',p.proconfig,
 'runtimeExecute',has_function_privilege('app_tenant_runtime',p.oid,'EXECUTE'),
 'anonExecute',has_function_privilege('anon',p.oid,'EXECUTE'),
 'authenticatedExecute',has_function_privilege('authenticated',p.oid,'EXECUTE'),
 'serviceExecute',has_function_privilege('service_role',p.oid,'EXECUTE')) details
from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='saas_control' order by p.proname;
select 'policy' section,schemaname||'.'||tablename||'.'||policyname object_identity,
 jsonb_build_object('roles',roles,'command',cmd,'usingPresent',qual is not null,'checkPresent',with_check is not null) details
from pg_policies where schemaname='saas_control' or policyname like 'task8_%' order by schemaname,tablename,policyname;
-- Catalog-only: do not require SQL Editor/table access to private runtime rows.
-- Defaults establish install intent, never current operator runtime inventory.
select 'default_off_definition' section,'saas_control.runtime_config.'||a.attname object_identity,
 jsonb_build_object('defaultExpression',pg_get_expr(d.adbin,d.adrelid),'currentRuntimeValue','NOT_VERIFIED') details
from pg_attribute a join pg_attrdef d on d.adrelid=a.attrelid and d.adnum=a.attnum
where a.attrelid='saas_control.runtime_config'::regclass and a.attname in('enabled','production_activation','provider_mode');
select 'history_protection' section,n.nspname||'.'||c.relname||'.'||t.tgname object_identity,
 jsonb_build_object('enabled',t.tgenabled,'routine',t.tgfoid::regprocedure::text) details
from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace
where n.nspname='saas_control' and not t.tgisinternal order by c.relname,t.tgname;
select 'owner' section,rolname object_identity,jsonb_build_object('login',rolcanlogin,'superuser',rolsuper,'bypassRls',rolbypassrls,
 'inherit',rolinherit,'createDb',rolcreatedb,'createRole',rolcreaterole,'replication',rolreplication) details
from pg_roles where rolname='saas_control_owner';
commit;
