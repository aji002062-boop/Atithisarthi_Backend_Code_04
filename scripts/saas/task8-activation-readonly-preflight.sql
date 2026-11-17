-- TASK 8 activation preflight V1 for the confirmed isolated staging project.
-- Export one complete CSV. The operator uses existing read privileges.
-- Existing operational and authentication tables are inspected by catalog only.
-- Private data reads are limited to runtime controls and seven aggregate counts.
begin isolation level repeatable read read only;
set local lock_timeout='2s';
set local statement_timeout='30s';
set local search_path=pg_catalog,public;

with
required_relations(schema_name,table_name) as(values
 ('public','hotel_ordering_settings'),('public','hotel_ordering_settings_audit'),('public','hotels'),
 ('saas_control','runtime_config'),('saas_control','admin_grants')
),
relations as(
 select e.*,format('%I.%I',e.schema_name,e.table_name) identity,
        c.oid,c.relkind,c.relowner,c.relrowsecurity,c.relforcerowsecurity,c.relacl
 from required_relations e
 left join pg_namespace n on n.nspname=e.schema_name
 left join pg_class c on c.relnamespace=n.oid and c.relname=e.table_name
),
audit_table as(select * from relations where identity='public.hotel_ordering_settings_audit'),
audit_columns as(
 select a.*,d.oid default_oid,d.adbin,d.adrelid
 from audit_table c join pg_attribute a on a.attrelid=c.oid
 left join pg_attrdef d on d.adrelid=a.attrelid and d.adnum=a.attnum
 where a.attnum>0 and not a.attisdropped
),
audit_sequence as(
 select c.oid,c.relkind,c.relowner,c.relacl from pg_class c
 join pg_namespace n on n.oid=c.relnamespace
 where n.nspname='public' and c.relname='hotel_ordering_settings_audit_id_seq'
),
required_routines(name) as(values('audit_hotel_ordering_settings_change'),('task3c_apply_canonical_owner')),
routines as(
 select e.name,p.oid,p.proowner,p.prosecdef,p.proconfig,p.proacl,p.prorettype
 from required_routines e left join pg_namespace n on n.nspname='public'
 left join pg_proc p on p.pronamespace=n.oid and p.proname=e.name and p.pronargs=0 and p.prokind='f'
),
role_names(name) as(
 select unnest(array['postgres','saas_control_owner','app_tenant_runtime','app_tenant_rpc_owner',
                     'app_auth_rpc_owner','service_role','anon','authenticated'])
 union select current_user::text union select session_user::text
 union select pg_get_userbyid(proowner)::text from routines where oid is not null
),
roles as(
 select e.name,r.oid,r.rolcanlogin,r.rolinherit,r.rolsuper,r.rolbypassrls,r.rolcreaterole,r.rolcreatedb,r.rolreplication
 from role_names e left join pg_roles r on r.rolname=e.name
),
triggers as(
 select c.identity,t.* from relations c join pg_trigger t on t.tgrelid=c.oid
 where c.identity='public.hotel_ordering_settings_audit'
    or (c.identity='public.hotel_ordering_settings' and not t.tgisinternal)
),
safety_counts(name,n) as(values
 ('admin_grants',(select count(*) from saas_control.admin_grants)),
 ('tenant_lifecycle',(select count(*) from saas_control.tenant_lifecycle)),
 ('plan_versions',(select count(*) from saas_control.plan_versions)),
 ('contracts',(select count(*) from saas_control.contracts)),
 ('subscriptions',(select count(*) from saas_control.subscriptions)),
 ('invoices',(select count(*) from saas_control.invoices)),
 ('payment_evidence',(select count(*) from saas_control.payment_evidence))
),
inventory as(
 select '00_context'::text section,'execution'::text object_identity,jsonb_build_object(
   'scriptVersion','TASK8_ACTIVATION_PREFLIGHT_V1','capturedAt',current_timestamp,
   'database',current_database(),'role',current_user,'sessionRole',session_user,
   'serverVersion',current_setting('server_version'),'transactionReadOnly',current_setting('transaction_read_only'),
   'sessionReplicationRole',current_setting('session_replication_role'),
   'scope','ORDERING_AUDIT_CATALOG_AND_TASK8_SAFETY_ONLY','fingerprintSearchPath','pg_catalog,public') details
 union all
 select 'runtime_safety_state','saas_control.runtime_config',jsonb_build_object(
   'rowCount',count(*),'singletonRows',count(*) filter(where singleton),
   'enabled',case when count(*)=1 then bool_or(enabled) end,
   'productionActivation',case when count(*)=1 then bool_or(production_activation) end,
   'providerMode',case when count(*)=1 then max(provider_mode) end,
   'operatorRlsActive',row_security_active('saas_control.runtime_config'::regclass),
   'readAuthority','EXISTING_OPERATOR_PRIVILEGES_ONLY')
 from saas_control.runtime_config
 union all
 select 'task8_safety_count',name,jsonb_build_object('count',n,
   'operatorRlsActive',row_security_active(to_regclass(format('saas_control.%I',name))),
   'readAuthority','EXISTING_OPERATOR_PRIVILEGES_ONLY') from safety_counts
 union all
 select 'role',r.name,jsonb_build_object('present',r.oid is not null,'login',r.rolcanlogin,
   'inherit',r.rolinherit,'superuser',r.rolsuper,'bypassRls',r.rolbypassrls,
   'createRole',r.rolcreaterole,'createDb',r.rolcreatedb,'replication',r.rolreplication,
   'operatorCanSet',pg_has_role(current_user,r.oid,'SET'),
   'operatorInherits',pg_has_role(current_user,r.oid,'USAGE'),
   'privateSchemaUsage',has_schema_privilege(r.oid,n.oid,'USAGE'),
   'privateSchemaCreate',has_schema_privilege(r.oid,n.oid,'CREATE'))
 from roles r left join pg_namespace n on n.nspname='saas_control'
 union all
 select 'membership',member.rolname||' -> '||target.rolname||'/'||grantor.rolname,jsonb_build_object(
   'member',member.rolname,'target',target.rolname,'grantor',grantor.rolname,
   'admin',m.admin_option,'inherit',m.inherit_option,'set',m.set_option)
 from pg_auth_members m join pg_roles member on member.oid=m.member
 join pg_roles target on target.oid=m.roleid join pg_roles grantor on grantor.oid=m.grantor
 where member.rolname in('saas_control_owner','app_tenant_runtime')
    or target.rolname in('saas_control_owner','app_tenant_runtime')
 union all
 select 'relation',identity,jsonb_build_object('present',oid is not null,'kind',relkind,
   'owner',pg_get_userbyid(relowner),'rls',relrowsecurity,'forceRls',relforcerowsecurity,
   'aclFingerprint',md5(relacl::text)) from relations
 union all
 select 'audit_column',format('public.hotel_ordering_settings_audit.%I',attname),jsonb_build_object(
   'position',attnum,'type',format_type(atttypid,atttypmod),'notNull',attnotnull,
   'identity',attidentity,'generated',attgenerated,'defaultPresent',default_oid is not null,
   'defaultFingerprint',md5(pg_get_expr(adbin,adrelid)),'aclFingerprint',md5(attacl::text)) from audit_columns
 union all
 select 'audit_constraint',c.identity||'.'||quote_ident(k.conname),jsonb_build_object(
   'type',k.contype,'validated',k.convalidated,'deferrable',k.condeferrable,'initiallyDeferred',k.condeferred,
   'columns',(select jsonb_agg(a.attname order by u.pos) from unnest(k.conkey) with ordinality u(attnum,pos)
              join pg_attribute a on a.attrelid=k.conrelid and a.attnum=u.attnum),
   'referencedRelation',case when k.confrelid<>0 then k.confrelid::regclass::text end,
   'referencedColumns',(select jsonb_agg(a.attname order by u.pos) from unnest(k.confkey) with ordinality u(attnum,pos)
                        join pg_attribute a on a.attrelid=k.confrelid and a.attnum=u.attnum),
   'fingerprint',md5(pg_get_constraintdef(k.oid,true)))
 from audit_table c join pg_constraint k on k.conrelid=c.oid
 union all
 select 'audit_policy',c.identity||'.'||quote_ident(p.polname),jsonb_build_object(
   'command',p.polcmd,'permissive',p.polpermissive,
   'roles',array(select case when x=0 then 'PUBLIC' else pg_get_userbyid(x)::text end from unnest(p.polroles)x order by 1),
   'usingPresent',p.polqual is not null,'checkPresent',p.polwithcheck is not null,
   'usingFingerprint',md5(pg_get_expr(p.polqual,p.polrelid)),
   'checkFingerprint',md5(pg_get_expr(p.polwithcheck,p.polrelid)))
 from audit_table c join pg_policy p on p.polrelid=c.oid
 union all
 select case when t.identity='public.hotel_ordering_settings_audit' then 'audit_trigger' else 'ordering_trigger' end,
   t.identity||'.'||quote_ident(t.tgname),jsonb_build_object(
   'enabled',t.tgenabled,'internal',t.tgisinternal,'typeBits',t.tgtype,'argumentCount',t.tgnargs,
   'routine',format('%I.%I(%s)',n.nspname,p.proname,pg_get_function_identity_arguments(p.oid)),
   'fingerprint',md5(pg_get_triggerdef(t.oid,true)))
 from triggers t join pg_proc p on p.oid=t.tgfoid join pg_namespace n on n.oid=p.pronamespace
 union all
 select 'audit_routine','public.'||p.name||'()',jsonb_build_object(
   'present',p.oid is not null,'owner',pg_get_userbyid(p.proowner),'securityDefiner',p.prosecdef,
   'returnType',format_type(p.prorettype,null),
   'searchPath',(select substr(s,13) from unnest(p.proconfig)s where s like 'search_path=%'),
   'fingerprint',md5(pg_get_functiondef(p.oid)),
   'fingerprintLf',md5(replace(pg_get_functiondef(p.oid),E'\r\n',E'\n')),
   'aclFingerprint',md5(p.proacl::text),
   'directPublicExecute',exists(select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
                               where a.grantee=0 and a.privilege_type='EXECUTE')) from routines p
 union all
 select 'audit_sequence','public.hotel_ordering_settings_audit_id_seq',jsonb_build_object(
   'present',s.oid is not null,'kind',s.relkind,'owner',pg_get_userbyid(s.relowner),
   'aclFingerprint',md5(s.relacl::text),'attachedToAuditId',exists(
     select 1 from audit_columns a join pg_depend d on d.refobjid=a.attrelid and d.refobjsubid=a.attnum
     where a.attname='id' and d.objid=s.oid and d.objsubid=0 and d.deptype='i'
       and d.classid='pg_catalog.pg_class'::regclass and d.refclassid='pg_catalog.pg_class'::regclass))
 from (values(1))v(x) left join audit_sequence s on true
 union all
 select 'audit_access',r.name,jsonb_build_object('rolePresent',r.oid is not null,
   'publicSchemaUsage',has_schema_privilege(r.oid,ns.oid,'USAGE'),
   'auditSelect',has_any_column_privilege(r.oid,a.oid,'SELECT'),
   'auditInsert',has_table_privilege(r.oid,a.oid,'INSERT'),
   'auditAnyColumnInsert',has_any_column_privilege(r.oid,a.oid,'INSERT'),
   'auditUpdate',has_any_column_privilege(r.oid,a.oid,'UPDATE'),
   'auditDelete',has_table_privilege(r.oid,a.oid,'DELETE'),
   'auditTruncate',has_table_privilege(r.oid,a.oid,'TRUNCATE'),
   'hotelLookupColumnsSelect',(select count(*)=3 and bool_and(has_column_privilege(r.oid,h.oid,c.attnum,'SELECT'))
     from pg_attribute c where c.attrelid=h.oid and c.attnum>0 and not c.attisdropped and c.attname in('id','slug','tenant_id')),
   'sequenceUsage',case when s.relkind='S' then has_sequence_privilege(r.oid,s.oid,'USAGE') end,
   'sequenceSelect',case when s.relkind='S' then has_sequence_privilege(r.oid,s.oid,'SELECT') end,
   'sequenceUpdate',case when s.relkind='S' then has_sequence_privilege(r.oid,s.oid,'UPDATE') end)
 from roles r cross join audit_table a
 join relations h on h.identity='public.hotels'
 left join pg_namespace ns on ns.nspname='public'
 left join audit_sequence s on true
),
section_counts as(select section,count(*) n from inventory group by section),
sentinel as(
 select 'zz_sentinel'::text section,'complete'::text object_identity,jsonb_build_object(
   'scriptVersion','TASK8_ACTIVATION_PREFLIGHT_V1','inventoryRows',(select count(*) from inventory),
   'totalRows',(select count(*)+1 from inventory),'sectionCounts',(select jsonb_object_agg(section,n order by section) from section_counts),
   'transactionReadOnly',current_setting('transaction_read_only'),'noCustomerOperationalRows',true,
   'task8PrivateSafetyRowsRead',true,'safetyCountRelations',7) details
)
select section,object_identity,details from inventory
union all select section,object_identity,details from sentinel
order by section,object_identity;
commit;
