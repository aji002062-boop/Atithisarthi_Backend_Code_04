-- TASK 8 installed acceptance V1. READ ONLY catalog plus safety state.
-- Run only in the confirmed isolated staging project after the reported attempt.
-- Reads exactly three Task 8 runtime controls and aggregate counts in seven new
-- Task 8 tables through existing operator rights. No grants or SET ROLE occur.
-- No credentials, customer operational records or function bodies are returned.
-- Permission errors must be returned unchanged; do not broaden rights to run it.
begin isolation level repeatable read read only;
set local lock_timeout='2s';
set local statement_timeout='30s';
set local search_path=pg_catalog,public;
with
required_private_tables(name) as(values
 ('runtime_config'),('admin_grants'),('tenant_lifecycle'),('onboarding_steps'),
 ('plan_versions'),('contracts'),('subscriptions'),('trial_claims'),
 ('trial_extensions'),('invoices'),('credits'),('payment_evidence'),('domains'),
 ('support_grants'),('audit_events'),('idempotency'),('stepup_proofs')
),
required_private_routines(name) as(values
 ('fail'),('shape'),('digest'),('sensitive'),('authorize'),('consume_stepup'),
 ('issue_stepup'),('immutable_record'),('immutable_plan'),('plan_projection'),
 ('subscription_projection'),('tenant_projection'),('usage'),('readiness'),
 ('validate_step'),('assert_unused_draft'),('realize_step'),('execute'),
 ('register_owner'),('commercial_window_allowed'),('can_use'),('resource_quota_guard')
),
required_entrypoints(name) as(values
 ('execute'),('issue_stepup'),('register_owner'),('can_use')
),
canonical_tables(name) as(values
 ('tenants'),('hotels'),('hotel_staff_access'),('admin_users'),('auth_sessions'),
 ('hotel_profiles'),('hotel_feature_settings'),('hotel_notification_settings'),
 ('hotel_ordering_settings'),('rooms'),('room_types'),('menu_items'),
 ('menu_categories'),('restaurant_tables'),('orders'),('room_bookings'),('guest_stays')
),
private_namespace as(select oid,nspowner,nspacl from pg_namespace where nspname='saas_control'),
private_relations as(
 select c.* from pg_class c join private_namespace n on n.oid=c.relnamespace
 where c.relkind in('r','p','v','m','f','S')
),
private_tables as(select * from private_relations where relkind in('r','p')),
private_columns as(
 select c.relname,c.oid relation_oid,a.* from private_tables c join pg_attribute a on a.attrelid=c.oid
 where a.attnum>0 and not a.attisdropped
),
private_routines as(
 select p.*,format('%I.%I(%s)',n.nspname,p.proname,pg_get_function_identity_arguments(p.oid)) identity
 from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='saas_control'
),
public_relations as(
 select c.* from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public'
),
canonical_catalog as(
 select e.name,c.oid,c.relkind,c.relowner,c.relrowsecurity,c.relforcerowsecurity
 from canonical_tables e left join public_relations c on c.relname=e.name
),
public_task8_policies as(
 select p.*,c.relname from pg_policy p join public_relations c on c.oid=p.polrelid
 where p.polname like 'task8\_%' escape '\'
),
public_task8_triggers as(
 select t.*,c.relname from pg_trigger t join public_relations c on c.oid=t.tgrelid
 where not t.tgisinternal and t.tgname like 'task8\_%' escape '\'
),
legacy_triggers as(
 select t.*,c.name relation from pg_trigger t join canonical_catalog c on c.oid=t.tgrelid
 where not t.tgisinternal and t.tgname not like 'task8\_%' escape '\'
),
role_names(name) as(
 select x from unnest(array['postgres','anon','authenticated','service_role',
 'app_tenant_runtime','app_tenant_rpc_owner','app_auth_rpc_owner','saas_control_owner']) x
 union select current_user::text union select session_user::text
),
role_catalog as(
 select e.name,r.oid,r.rolcanlogin,r.rolsuper,r.rolinherit,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls
 from role_names e left join pg_roles r on r.rolname=e.name
),
owner_defaults as(
 select d.*,n.nspname schema_name from pg_default_acl d join pg_roles r on r.oid=d.defaclrole
 left join pg_namespace n on n.oid=d.defaclnamespace
 where r.rolname='saas_control_owner' and (d.defaclnamespace=0 or n.nspname='saas_control')
),
owner_global_function_default as(
 select r.oid owner_oid,d.oid stored_oid,coalesce(d.defaclacl,acldefault('f',r.oid)) effective_acl
 from pg_roles r left join pg_default_acl d on d.defaclrole=r.oid and d.defaclnamespace=0 and d.defaclobjtype='f'
 where r.rolname='saas_control_owner'
),
inventory as(
 select '00_context'::text section,'execution'::text object_identity,jsonb_build_object(
 'scriptVersion','TASK8_INSTALLED_ACCEPTANCE_V1','capturedAt',current_timestamp,
 'database',current_database(),'role',current_user,'sessionRole',session_user,
 'serverVersion',current_setting('server_version'),'transactionReadOnly',current_setting('transaction_read_only'),
 'scope','CATALOG_PLUS_TASK8_SAFETY_FLAGS_AND_COUNTS','sourceBinding','SOURCE_WHITELIST_INSTALLED_ACCEPTANCE_V1_NO_QUERY_SIGNATURE',
 'runtimeValues','READ_DIRECTLY_EXISTING_OPERATOR_RIGHTS','fingerprintSearchPath','pg_catalog,public') details
 union all
 select 'private_namespace','saas_control',jsonb_build_object('present',n.oid is not null,
 'owner',case when n.oid is not null then pg_get_userbyid(n.nspowner)end,
 'operatorUsage',case when n.oid is not null then has_schema_privilege(current_user,n.oid,'USAGE')else false end,
 'operatorCreate',case when n.oid is not null then has_schema_privilege(current_user,n.oid,'CREATE')else false end)
 from (values(1))v(x)left join private_namespace n on true
 union all
 select 'required_private_table','saas_control.'||e.name,jsonb_build_object('present',c.oid is not null,
 'kind',c.relkind,'rls',c.relrowsecurity,'forceRls',c.relforcerowsecurity,
 'owner',case when c.oid is not null then pg_get_userbyid(c.relowner)end)
 from required_private_tables e left join private_tables c on c.relname=e.name
 union all
 select 'private_relation','saas_control.'||c.relname,jsonb_build_object('kind',c.relkind,
 'owner',pg_get_userbyid(c.relowner),'rls',c.relrowsecurity,'forceRls',c.relforcerowsecurity,
 'expectedTable',exists(select 1 from required_private_tables e where e.name=c.relname))
 from private_tables c
 union all
 select 'private_object','saas_control.'||c.relname,jsonb_build_object('kind',c.relkind,
 'owner',pg_get_userbyid(c.relowner),'expectedTable',exists(select 1 from required_private_tables e where e.name=c.relname))
 from private_relations c
 union all
 select 'private_table_access',r.name||'/saas_control.'||c.relname,jsonb_build_object('rolePresent',r.oid is not null,
 'select',case when r.oid is not null then has_table_privilege(r.oid,c.oid,'SELECT')else false end,
 'insert',case when r.oid is not null then has_table_privilege(r.oid,c.oid,'INSERT')else false end,
 'update',case when r.oid is not null then has_table_privilege(r.oid,c.oid,'UPDATE')else false end,
 'delete',case when r.oid is not null then has_table_privilege(r.oid,c.oid,'DELETE')else false end,
 'truncate',case when r.oid is not null then has_table_privilege(r.oid,c.oid,'TRUNCATE')else false end,
 'references',case when r.oid is not null then has_table_privilege(r.oid,c.oid,'REFERENCES')else false end,
 'trigger',case when r.oid is not null then has_table_privilege(r.oid,c.oid,'TRIGGER')else false end)
 from private_tables c cross join role_catalog r
 union all
 select 'private_column_access',r.name||'/saas_control.'||a.relname||'.'||a.attname,jsonb_build_object('rolePresent',r.oid is not null,
 'select',case when r.oid is not null then has_column_privilege(r.oid,a.relation_oid,a.attnum,'SELECT')else false end,
 'insert',case when r.oid is not null then has_column_privilege(r.oid,a.relation_oid,a.attnum,'INSERT')else false end,
 'update',case when r.oid is not null then has_column_privilege(r.oid,a.relation_oid,a.attnum,'UPDATE')else false end,
 'references',case when r.oid is not null then has_column_privilege(r.oid,a.relation_oid,a.attnum,'REFERENCES')else false end)
 from private_columns a cross join role_catalog r
 union all
 select 'private_table_grant','saas_control.'||c.relname||'/'||coalesce(grantee.rolname,'PUBLIC')||'/'||grantor.rolname||'/'||acl.privilege_type,
 jsonb_build_object('grantee',coalesce(grantee.rolname,'PUBLIC'),'grantor',grantor.rolname,
 'privilege',acl.privilege_type,'grantable',acl.is_grantable)
 from private_tables c cross join lateral aclexplode(coalesce(c.relacl,acldefault('r',c.relowner)))acl
 left join pg_roles grantee on grantee.oid=acl.grantee join pg_roles grantor on grantor.oid=acl.grantor
 union all
 select 'required_private_routine','saas_control.'||e.name,jsonb_build_object(
 'count',(select count(*)from private_routines p where p.proname=e.name),
 'entrypoint',exists(select 1 from required_entrypoints x where x.name=e.name))
 from required_private_routines e
 union all
 select 'private_routine',p.identity,jsonb_build_object('name',p.proname,'kind',p.prokind,
 'owner',pg_get_userbyid(p.proowner),'securityDefiner',p.prosecdef,'strict',p.proisstrict,
 'volatility',p.provolatile,'leakproof',p.proleakproof,'argumentCount',p.pronargs,
 'argumentTypes',array(select format_type(a.oid,null)from unnest(p.proargtypes::oid[])with ordinality a(oid,position)order by a.position),
 'returnType',format_type(p.prorettype,null),
 'searchPath',(select substr(s,13)from unnest(p.proconfig)s where s like 'search_path=%'),
 'fingerprint',case when p.prokind in('f','p')then md5(pg_get_functiondef(p.oid))end,
 'fingerprintLf',case when p.prokind in('f','p')then md5(replace(pg_get_functiondef(p.oid),E'\r\n',E'\n'))end,
 'aclFingerprint',md5(coalesce(p.proacl::text,'POSTGRESQL_DEFAULT_ACL')),
 'entrypoint',exists(select 1 from required_entrypoints e where e.name=p.proname),
 'expectedName',exists(select 1 from required_private_routines e where e.name=p.proname),
 'directPublicExecute',exists(select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner)))a where a.grantee=0 and a.privilege_type='EXECUTE'))
 from private_routines p
 union all
 select 'private_routine_access',r.name||'/'||p.identity,jsonb_build_object('rolePresent',r.oid is not null,
 'execute',case when r.oid is not null then has_function_privilege(r.oid,p.oid,'EXECUTE')else false end)
 from private_routines p cross join role_catalog r
 union all
 select 'private_routine_grant',p.identity||'/'||coalesce(grantee.rolname,'PUBLIC')||'/'||grantor.rolname||'/'||acl.privilege_type,
 jsonb_build_object('grantee',coalesce(grantee.rolname,'PUBLIC'),'grantor',grantor.rolname,
 'privilege',acl.privilege_type,'grantable',acl.is_grantable)
 from private_routines p cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner)))acl
 left join pg_roles grantee on grantee.oid=acl.grantee join pg_roles grantor on grantor.oid=acl.grantor
 union all
 select 'private_policy','saas_control.'||c.relname||'.'||p.polname,jsonb_build_object(
 'name',p.polname,'command',p.polcmd,'permissive',p.polpermissive,
 'roles',array(select case when x=0 then 'PUBLIC'else r.rolname::text end from unnest(p.polroles)x left join pg_roles r on r.oid=x order by 1),
 'usingPresent',p.polqual is not null,'checkPresent',p.polwithcheck is not null,
 'usingFingerprint',case when p.polqual is not null then md5(pg_get_expr(p.polqual,p.polrelid,false))end,
 'checkFingerprint',case when p.polwithcheck is not null then md5(pg_get_expr(p.polwithcheck,p.polrelid,false))end)
 from pg_policy p join private_tables c on c.oid=p.polrelid
 union all
 select 'private_trigger','saas_control.'||c.relname||'.'||t.tgname,jsonb_build_object(
 'enabled',t.tgenabled,'typeBits',t.tgtype,'argumentCount',t.tgnargs,
 'routine',format('%I.%I(%s)',n.nspname,p.proname,pg_get_function_identity_arguments(p.oid)),
 'routineFingerprint',case when p.prokind in('f','p')then md5(pg_get_functiondef(p.oid))end,
 'routineFingerprintLf',case when p.prokind in('f','p')then md5(replace(pg_get_functiondef(p.oid),E'\r\n',E'\n'))end,
 'fingerprint',md5(pg_get_triggerdef(t.oid,true)))
 from pg_trigger t join private_tables c on c.oid=t.tgrelid join pg_proc p on p.oid=t.tgfoid
 join pg_namespace n on n.oid=p.pronamespace where not t.tgisinternal
 union all
 select 'private_sequence','saas_control.'||c.relname,jsonb_build_object('owner',pg_get_userbyid(c.relowner),
 'aclFingerprint',md5(coalesce(c.relacl::text,'POSTGRESQL_DEFAULT_ACL')))
 from private_relations c where c.relkind='S'
 union all
 select 'private_sequence_access',r.name||'/saas_control.'||c.relname,jsonb_build_object('rolePresent',r.oid is not null,
 'usage',case when r.oid is not null then has_sequence_privilege(r.oid,c.oid,'USAGE')else false end,
 'select',case when r.oid is not null then has_sequence_privilege(r.oid,c.oid,'SELECT')else false end,
 'update',case when r.oid is not null then has_sequence_privilege(r.oid,c.oid,'UPDATE')else false end)
 from private_relations c cross join role_catalog r where c.relkind='S'
 union all
 select 'owner_default_acl_scope','saas_control_owner',jsonb_build_object('schemas',jsonb_build_array('GLOBAL','saas_control'),
 'storedDefaultAclRows',(select count(*)from owner_defaults),
 'meaning','Schema-level revocation alone cannot remove built-in global function PUBLIC EXECUTE; inspect global fallback and expanded grants.')
 union all
 select 'owner_default_acl',coalesce(d.schema_name,'GLOBAL')||'/'||d.defaclobjtype::text,
 jsonb_build_object('schema',coalesce(d.schema_name,'GLOBAL'),'objectType',d.defaclobjtype,
 'storedEntryCount',cardinality(d.defaclacl),'aclFingerprint',md5(d.defaclacl::text))from owner_defaults d
 union all
 select 'owner_default_acl_grant',coalesce(d.schema_name,'GLOBAL')||'/'||d.defaclobjtype::text||'/'||coalesce(grantee.rolname,'PUBLIC')||'/'||grantor.rolname||'/'||acl.privilege_type,
 jsonb_build_object('schema',coalesce(d.schema_name,'GLOBAL'),'objectType',d.defaclobjtype,
 'grantee',coalesce(grantee.rolname,'PUBLIC'),'grantor',grantor.rolname,'privilege',acl.privilege_type,'grantable',acl.is_grantable)
 from owner_defaults d cross join lateral aclexplode(d.defaclacl)acl
 left join pg_roles grantee on grantee.oid=acl.grantee join pg_roles grantor on grantor.oid=acl.grantor
 union all
 select 'owner_function_default','GLOBAL',jsonb_build_object('storedGlobalOverridePresent',stored_oid is not null,
 'effectiveGlobalAclFingerprint',md5(effective_acl::text),
 'globalPublicExecute',exists(select 1 from aclexplode(effective_acl)a where a.grantee=0 and a.privilege_type='EXECUTE'),
 'schemaPublicExecute',exists(select 1 from owner_defaults d cross join lateral aclexplode(d.defaclacl)a
 where d.defaclnamespace<>0 and d.defaclobjtype='f'and a.grantee=0 and a.privilege_type='EXECUTE'))
 from owner_global_function_default
 union all
 select 'role',r.name,jsonb_build_object('present',r.oid is not null,'login',r.rolcanlogin,'superuser',r.rolsuper,
 'inherit',r.rolinherit,'createDb',r.rolcreatedb,'createRole',r.rolcreaterole,'replication',r.rolreplication,'bypassRls',r.rolbypassrls)
 from role_catalog r
 union all
 select 'membership',member.rolname||' -> '||target.rolname||'/'||grantor.rolname,
 jsonb_build_object('member',member.rolname,'target',target.rolname,'grantor',grantor.rolname,
 'admin',m.admin_option,'inherit',m.inherit_option,'set',m.set_option,
 'operatorCanSetTarget',pg_has_role(current_user,target.oid,'SET'))
 from pg_auth_members m join pg_roles member on member.oid=m.member join pg_roles target on target.oid=m.roleid
 join pg_roles grantor on grantor.oid=m.grantor
 where member.rolname in('saas_control_owner','app_tenant_runtime')or target.rolname in('saas_control_owner','app_tenant_runtime')
 union all
 select 'private_schema_access',r.name||'/saas_control',jsonb_build_object('rolePresent',r.oid is not null,'schemaPresent',n.oid is not null,
 'usage',case when r.oid is not null and n.oid is not null then has_schema_privilege(r.oid,n.oid,'USAGE')else false end,
 'create',case when r.oid is not null and n.oid is not null then has_schema_privilege(r.oid,n.oid,'CREATE')else false end)
 from role_catalog r left join private_namespace n on true
 union all
 select 'canonical_relation','public.'||c.name,jsonb_build_object('present',c.oid is not null,'kind',c.relkind,
 'owner',case when c.oid is not null then pg_get_userbyid(c.relowner)end,'rls',c.relrowsecurity,'forceRls',c.relforcerowsecurity)
 from canonical_catalog c
 union all
 select 'public_task8_policy','public.'||p.relname||'.'||p.polname,jsonb_build_object(
 'command',p.polcmd,'permissive',p.polpermissive,
 'roles',array(select case when x=0 then 'PUBLIC'else r.rolname::text end from unnest(p.polroles)x left join pg_roles r on r.oid=x order by 1),
 'usingPresent',p.polqual is not null,'checkPresent',p.polwithcheck is not null,
 'usingFingerprint',case when p.polqual is not null then md5(pg_get_expr(p.polqual,p.polrelid,false))end,
 'checkFingerprint',case when p.polwithcheck is not null then md5(pg_get_expr(p.polwithcheck,p.polrelid,false))end)
 from public_task8_policies p
 union all
 select 'public_task8_trigger','public.'||t.relname||'.'||t.tgname,jsonb_build_object(
 'enabled',t.tgenabled,'typeBits',t.tgtype,'argumentCount',t.tgnargs,
 'routine',format('%I.%I(%s)',n.nspname,p.proname,pg_get_function_identity_arguments(p.oid)),
 'routineOwner',pg_get_userbyid(p.proowner),'routineSecurityDefiner',p.prosecdef,
 'routineFingerprint',case when p.prokind in('f','p')then md5(pg_get_functiondef(p.oid))end,
 'routineFingerprintLf',case when p.prokind in('f','p')then md5(replace(pg_get_functiondef(p.oid),E'\r\n',E'\n'))end,
 'fingerprint',md5(pg_get_triggerdef(t.oid,true)))
 from public_task8_triggers t join pg_proc p on p.oid=t.tgfoid join pg_namespace n on n.oid=p.pronamespace
 union all
 select 'public_legacy_trigger','public.'||t.relation||'.'||t.tgname,jsonb_build_object(
 'enabled',t.tgenabled,'typeBits',t.tgtype,'argumentCount',t.tgnargs,
 'routine',format('%I.%I(%s)',n.nspname,p.proname,pg_get_function_identity_arguments(p.oid)),
 'routineOwner',pg_get_userbyid(p.proowner),'routineSecurityDefiner',p.prosecdef,
 'routineSearchPath',(select substr(s,13)from unnest(p.proconfig)s where s like 'search_path=%'),
 'routineFingerprint',case when p.prokind in('f','p')then md5(pg_get_functiondef(p.oid))end,
 'routineFingerprintLf',case when p.prokind in('f','p')then md5(replace(pg_get_functiondef(p.oid),E'\r\n',E'\n'))end,
 'fingerprint',md5(pg_get_triggerdef(t.oid,true)))
 from legacy_triggers t join pg_proc p on p.oid=t.tgfoid join pg_namespace n on n.oid=p.pronamespace
 union all
 select 'runtime_definition','saas_control.runtime_config.'||a.attname,jsonb_build_object(
 'defaultPresent',a.atthasdef,'defaultFingerprint',case when d.oid is not null then md5(pg_get_expr(d.adbin,d.adrelid,false))end,
 'currentRuntimeValue','SEE_RUNTIME_SAFETY_STATE')
 from private_columns a left join pg_attrdef d on d.adrelid=a.relation_oid and d.adnum=a.attnum
 where a.relname='runtime_config'and a.attname in('enabled','production_activation','provider_mode')
 union all
 select 'runtime_state','actual_values',jsonb_build_object('status','READ_DIRECTLY_EXISTING_OPERATOR_RIGHTS',
 'scope','TASK8_RUNTIME_CONTROLS_AND_SEVEN_AGGREGATE_COUNTS_ONLY',
 'definitionNormalization','CRLF_TO_LF_ONLY_NO_OTHER_REWRITE',
 'meaning','Only existing operator privileges are used. No permissions or roles are changed. Customer operational tables are not read.')
 union all
 select 'runtime_safety_state','saas_control.runtime_config',jsonb_build_object(
 'rowCount',count(*),'singletonRows',count(*)filter(where singleton),
 'enabled',case when count(*)=1 then bool_or(enabled)end,
 'productionActivation',case when count(*)=1 then bool_or(production_activation)end,
 'providerMode',case when count(*)=1 then max(provider_mode)end,
 'readAuthority','EXISTING_OPERATOR_PRIVILEGES_ONLY')from saas_control.runtime_config
 union all
 select 'task8_safety_count',e.name,jsonb_build_object('count',e.n,
 'readAuthority','EXISTING_OPERATOR_PRIVILEGES_ONLY')
 from(values
 ('admin_grants',(select count(*)from saas_control.admin_grants)),
 ('tenant_lifecycle',(select count(*)from saas_control.tenant_lifecycle)),
 ('plan_versions',(select count(*)from saas_control.plan_versions)),
 ('contracts',(select count(*)from saas_control.contracts)),
 ('subscriptions',(select count(*)from saas_control.subscriptions)),
 ('invoices',(select count(*)from saas_control.invoices)),
 ('payment_evidence',(select count(*)from saas_control.payment_evidence)))e(name,n)
),
section_counts as(select section,count(*)n from inventory group by section),
sentinel as(
 select 'zz_sentinel'::text section,'complete'::text object_identity,jsonb_build_object(
 'scriptVersion','TASK8_INSTALLED_ACCEPTANCE_V1','inventoryRows',(select count(*)from inventory),
 'totalRows',(select count(*)+1 from inventory),'requiredPrivateTables',(select count(*)from required_private_tables),
 'actualPrivateTables',(select count(*)from private_tables),'requiredPrivateRoutines',(select count(*)from required_private_routines),
 'actualPrivateRoutines',(select count(*)from private_routines),'requiredEntrypoints',(select count(*)from required_entrypoints),
 'canonicalRelations',(select count(*)from canonical_tables),
 'sectionCounts',(select jsonb_object_agg(section,n order by section)from section_counts),
 'transactionReadOnly',current_setting('transaction_read_only'),'noCustomerOperationalRows',true,
 'task8PrivateSafetyRowsRead',true,'safetyCountRelations',7,
 'runtimeValues','READ_DIRECTLY_EXISTING_OPERATOR_RIGHTS')details
)
select section,object_identity,details from inventory
union all select section,object_identity,details from sentinel
order by section,object_identity;
commit;
