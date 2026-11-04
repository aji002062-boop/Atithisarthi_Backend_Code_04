-- TASK 8 staging failure inspection V1. Metadata only, READ ONLY.
-- The initial ROLLBACK clears a failed installation transaction, if still open.
-- This does not retry installation, change permissions, disable event triggers,
-- read business/private rows, call private functions, or reveal function bodies.
-- Absent private objects are reported safely through catalog OID lookups.
rollback;
begin isolation level repeatable read read only;
set local lock_timeout='2s';
set local statement_timeout='30s';
set local search_path=pg_catalog,public;
with
private_namespace as(select oid,nspname,nspowner,nspacl from pg_namespace where nspname='saas_control'),
private_objects as(select c.* from pg_class c join private_namespace n on n.oid=c.relnamespace),
private_routines as(
 select p.*,format('%I.%I(%s)',n.nspname,p.proname,pg_get_function_identity_arguments(p.oid)) identity
 from pg_proc p join private_namespace n on n.oid=p.pronamespace
),
event_catalog as(
 select e.*,format('%I.%I(%s)',n.nspname,p.proname,pg_get_function_identity_arguments(p.oid)) routine_identity,
 p.proowner,p.prosecdef,p.proconfig,p.prokind,p.proacl
 from pg_event_trigger e join pg_proc p on p.oid=e.evtfoid join pg_namespace n on n.oid=p.pronamespace
),
event_routines as(
 select p.*,format('%I.%I(%s)',n.nspname,p.proname,pg_get_function_identity_arguments(p.oid)) identity
 from pg_proc p join pg_namespace n on n.oid=p.pronamespace where p.oid in(select evtfoid from event_catalog)
),
event_dependencies as(
 select p.identity routine_identity,d.*,c.relname referenced_catalog,
 identified.type referenced_type,identified.schema referenced_schema,
 identified.name referenced_name,identified.identity referenced_identity
 from event_routines p join pg_depend d on d.objid=p.oid and d.classid=(
  select c.oid from pg_class c join pg_namespace n on n.oid=c.relnamespace
  where n.nspname='pg_catalog'and c.relname='pg_proc')
 join pg_class c on c.oid=d.refclassid
 cross join lateral pg_identify_object(d.refclassid,d.refobjid,d.refobjsubid)identified
),
role_names(name) as(
 select x from unnest(array['postgres','saas_control_owner','app_tenant_runtime'])x
 union select current_user::text union select session_user::text
 union select pg_get_userbyid(evtowner)from event_catalog
 union select pg_get_userbyid(proowner)from event_routines
 union select pg_get_userbyid(relowner)from private_objects
 union select pg_get_userbyid(proowner)from private_routines
),
role_catalog as(
 select e.name,r.oid,r.rolcanlogin,r.rolsuper,r.rolinherit,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls
 from role_names e left join pg_roles r on r.rolname=e.name
),
public_task8_policies as(
 select p.*,c.relname from pg_policy p join pg_class c on c.oid=p.polrelid
 join pg_namespace n on n.oid=c.relnamespace
 where n.nspname='public'and p.polname like 'task8\_%' escape '\'
),
public_task8_triggers as(
 select t.*,c.relname from pg_trigger t join pg_class c on c.oid=t.tgrelid
 join pg_namespace n on n.oid=c.relnamespace
 where n.nspname='public'and not t.tgisinternal and t.tgname like 'task8\_%' escape '\'
),
inventory as(
 select '00_context' section,'execution' object_identity,jsonb_build_object(
 'scriptVersion','TASK8_STAGING_FAILURE_INSPECT_V1','capturedAt',current_timestamp,
 'database',current_database(),'role',current_user,'sessionRole',session_user,
 'serverVersion',current_setting('server_version'),'transactionReadOnly',current_setting('transaction_read_only'),
 'scope','CATALOG_ONLY_AFTER_REPORTED_INSTALL_FAILURE','runtimeValues','NOT_VERIFIED_BY_CATALOG',
 'sourceBinding','SOURCE_WHITELIST_FAILURE_INSPECT_V1_NO_QUERY_SIGNATURE',
 'eventDependencyLimit','Catalog dependencies do not include every dynamic SQL or PL/pgSQL body reference.') details
 union all
 select 'extension',e.extname,jsonb_build_object('version',e.extversion,'schema',n.nspname,
 'owner',pg_get_userbyid(e.extowner))from pg_extension e join pg_namespace n on n.oid=e.extnamespace
 union all
 -- Fixed benign setting names only: never export arbitrary role/config values.
 select 'setting',s.name,jsonb_build_object('value',s.setting,'pendingRestart',s.pending_restart)
 from pg_settings s where s.name in('row_security','session_replication_role',
 'shared_preload_libraries','session_preload_libraries','local_preload_libraries')
 union all
 select 'absence_summary','task8_install_objects',jsonb_build_object(
 'namespacePresent',exists(select 1 from private_namespace),
 'privateObjectCount',(select count(*)from private_objects),
 'privateRoutineCount',(select count(*)from private_routines),
 'ownerRolePresent',exists(select 1 from pg_roles where rolname='saas_control_owner'),
 'publicTask8PolicyCount',(select count(*)from public_task8_policies),
 'publicTask8TriggerCount',(select count(*)from public_task8_triggers),
 'catalogState',case when not exists(select 1 from private_namespace)
 and not exists(select 1 from private_objects)and not exists(select 1 from private_routines)
 and not exists(select 1 from pg_roles where rolname='saas_control_owner')
 and not exists(select 1 from public_task8_policies)and not exists(select 1 from public_task8_triggers)
 then 'NO_TASK8_INSTALL_OBJECTS_PRESENT'else 'PRESENT_REQUIRES_REVIEW'end,
 'meaning','Catalog absence/presence is current metadata only; it does not prove transaction history or business-row preservation.')
 union all
 select 'operator','current',jsonb_build_object('role',current_user,'sessionRole',session_user,
 'superuser',r.rolsuper,'inherit',r.rolinherit,'bypassRls',r.rolbypassrls,'createRole',r.rolcreaterole,
 'databaseCreate',has_database_privilege(current_user,current_database(),'CREATE'),
 'publicSchemaUsage',has_schema_privilege(current_user,'public','USAGE'),
 'publicSchemaCreate',has_schema_privilege(current_user,'public','CREATE'),
 'canSetSaasOwner',case when owner.oid is not null then pg_has_role(current_user,owner.oid,'SET')end,
 'inheritsSaasOwner',case when owner.oid is not null then pg_has_role(current_user,owner.oid,'USAGE')end,
 'memberOfSaasOwner',case when owner.oid is not null then pg_has_role(current_user,owner.oid,'MEMBER')end,
 'createroleSelfGrant',current_setting('createrole_self_grant',true))
 from pg_roles r left join pg_roles owner on owner.rolname='saas_control_owner'where r.rolname=current_user
 union all
 select 'namespace',e.name,jsonb_build_object('present',n.oid is not null,
 'owner',case when n.oid is not null then pg_get_userbyid(n.nspowner)end,
 'aclFingerprint',case when n.oid is not null then md5(coalesce(n.nspacl::text,'POSTGRESQL_DEFAULT_ACL'))end,
 'operatorUsage',case when n.oid is not null then has_schema_privilege(current_user,n.oid,'USAGE')else false end,
 'operatorCreate',case when n.oid is not null then has_schema_privilege(current_user,n.oid,'CREATE')else false end)
 from (values('saas_control'),('public'))e(name)left join pg_namespace n on n.nspname=e.name
 union all
 select 'target_relation','saas_control.runtime_config',jsonb_build_object('present',c.oid is not null,
 'kind',c.relkind,'owner',case when c.oid is not null then pg_get_userbyid(c.relowner)end,
 'rls',c.relrowsecurity,'forceRls',c.relforcerowsecurity,
 'operatorIsExactOwner',case when c.oid is not null then c.relowner=r.oid else false end,
 'operatorInheritsOwner',case when c.oid is not null then pg_has_role(current_user,c.relowner,'USAGE')else false end,
 'operatorCanSetOwner',case when c.oid is not null then pg_has_role(current_user,c.relowner,'SET')else false end)
 from (values(1))v(x)left join private_objects c on c.relname='runtime_config'
 join pg_roles r on r.rolname=current_user
 union all
 select 'private_object','saas_control.'||c.relname,jsonb_build_object('kind',c.relkind,
 'owner',pg_get_userbyid(c.relowner),'rls',c.relrowsecurity,'forceRls',c.relforcerowsecurity,
 'persistence',c.relpersistence,'aclFingerprint',md5(coalesce(c.relacl::text,'POSTGRESQL_DEFAULT_ACL')),
 'operatorInheritsOwner',pg_has_role(current_user,c.relowner,'USAGE'),
 'operatorCanSetOwner',pg_has_role(current_user,c.relowner,'SET'))from private_objects c
 union all
 select 'private_routine',p.identity,jsonb_build_object('owner',pg_get_userbyid(p.proowner),
 'kind',p.prokind,'securityDefiner',p.prosecdef,
 'searchPath',(select substr(s,13)from unnest(p.proconfig)s where s like 'search_path=%'),
 'fingerprint',case when p.prokind in('f','p')then md5(pg_get_functiondef(p.oid))end,
 'aclFingerprint',md5(coalesce(p.proacl::text,'POSTGRESQL_DEFAULT_ACL')))from private_routines p
 union all
 select 'role',r.name,jsonb_build_object('present',r.oid is not null,'login',r.rolcanlogin,
 'superuser',r.rolsuper,'inherit',r.rolinherit,'createDb',r.rolcreatedb,'createRole',r.rolcreaterole,
 'replication',r.rolreplication,'bypassRls',r.rolbypassrls)from role_catalog r
 union all
 select 'membership',member.rolname||' -> '||target.rolname||'/'||grantor.rolname,
 jsonb_build_object('member',member.rolname,'target',target.rolname,'grantor',grantor.rolname,
 'admin',m.admin_option,'inherit',m.inherit_option,'set',m.set_option,
 'operatorCanSetTarget',pg_has_role(current_user,target.oid,'SET'),
 'operatorInheritsTarget',pg_has_role(current_user,target.oid,'USAGE'))
 from pg_auth_members m join pg_roles member on member.oid=m.member
 join pg_roles target on target.oid=m.roleid join pg_roles grantor on grantor.oid=m.grantor
 where member.rolname in(select name from role_names)or target.rolname in(select name from role_names)
 union all
 select 'event_trigger',e.evtname,jsonb_build_object('event',e.evtevent,'enabled',e.evtenabled,
 'tags',e.evttags,'owner',pg_get_userbyid(e.evtowner),'routine',e.routine_identity,
 'routineOwner',pg_get_userbyid(e.proowner),'routineSecurityDefiner',e.prosecdef,
 'routineSearchPath',(select substr(s,13)from unnest(e.proconfig)s where s like 'search_path=%'),
 'routineFingerprint',case when e.prokind in('f','p')then md5(pg_get_functiondef(e.evtfoid))end,
 'routineAclFingerprint',md5(coalesce(e.proacl::text,'POSTGRESQL_DEFAULT_ACL')))from event_catalog e
 union all
 select 'event_routine',p.identity,jsonb_build_object('owner',pg_get_userbyid(p.proowner),
 'kind',p.prokind,'securityDefiner',p.prosecdef,'volatility',p.provolatile,
 'searchPath',(select substr(s,13)from unnest(p.proconfig)s where s like 'search_path=%'),
 'fingerprint',case when p.prokind in('f','p')then md5(pg_get_functiondef(p.oid))end,
 'aclFingerprint',md5(coalesce(p.proacl::text,'POSTGRESQL_DEFAULT_ACL')))from event_routines p
 union all
 select 'event_routine_dependency',d.routine_identity||'/'||d.objsubid::text||'/'||d.refclassid::text||'/'||d.refobjid::text||'/'||d.refobjsubid::text||'/'||d.deptype::text,
 jsonb_build_object('routine',d.routine_identity,'objectSubId',d.objsubid,
 'referencedCatalog',d.referenced_catalog,'referencedType',d.referenced_type,
 'referencedSchema',d.referenced_schema,'referencedName',d.referenced_name,
 'referencedIdentity',d.referenced_identity,'dependencyType',d.deptype)from event_dependencies d
 union all
 select 'public_task8_policy','public.'||p.relname||'.'||p.polname,jsonb_build_object('command',p.polcmd,
 'permissive',p.polpermissive,'roles',array(select case when x=0 then 'PUBLIC'else r.rolname::text end
 from unnest(p.polroles)x left join pg_roles r on r.oid=x order by 1),
 'usingFingerprint',case when p.polqual is not null then md5(pg_get_expr(p.polqual,p.polrelid,false))end,
 'checkFingerprint',case when p.polwithcheck is not null then md5(pg_get_expr(p.polwithcheck,p.polrelid,false))end)
 from public_task8_policies p
 union all
 select 'public_task8_trigger','public.'||t.relname||'.'||t.tgname,jsonb_build_object('enabled',t.tgenabled,
 'typeBits',t.tgtype,'routine',format('%I.%I(%s)',n.nspname,p.proname,pg_get_function_identity_arguments(p.oid)),
 'routineOwner',pg_get_userbyid(p.proowner),'routineSecurityDefiner',p.prosecdef,
 'routineFingerprint',case when p.prokind in('f','p')then md5(pg_get_functiondef(p.oid))end,
 'fingerprint',md5(pg_get_triggerdef(t.oid,true)))
 from public_task8_triggers t join pg_proc p on p.oid=t.tgfoid join pg_namespace n on n.oid=p.pronamespace
),
section_counts as(select section,count(*)n from inventory group by section),
sentinel as(
 select 'zz_sentinel'::text section,'complete'::text object_identity,jsonb_build_object(
 'scriptVersion','TASK8_STAGING_FAILURE_INSPECT_V1','inventoryRows',(select count(*)from inventory),
 'totalRows',(select count(*)+1 from inventory),
 'privateObjects',(select count(*)from private_objects),'privateRoutines',(select count(*)from private_routines),
 'eventTriggers',(select count(*)from event_catalog),'eventRoutines',(select count(*)from event_routines),
 'eventDependencies',(select count(*)from event_dependencies),
 'publicTask8Policies',(select count(*)from public_task8_policies),
 'publicTask8Triggers',(select count(*)from public_task8_triggers),
 'sectionCounts',(select jsonb_object_agg(section,n order by section)from section_counts),
 'transactionReadOnly',current_setting('transaction_read_only'),'noBusinessOrPrivateRows',true,
 'runtimeValues','NOT_VERIFIED_BY_CATALOG')details
)
select section,object_identity,details from inventory
union all select section,object_identity,details from sentinel
order by section,object_identity;
commit;
