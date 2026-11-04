-- Task 8 compatibility preflight V2: metadata only, READ ONLY.
-- New file: does not rewrite/replay the accepted V1 or any Task 2-7 SQL.
-- Source-bound relation/column whitelist; never reads application business rows,
-- routine bodies, raw constraints/policies/default expressions, keys or sessions.
-- Current database name does not identify a Supabase project/environment.
begin isolation level repeatable read read only;
set local lock_timeout='2s';
set local statement_timeout='30s';
set local search_path=pg_catalog,public;
with
required_relations(name,purpose) as(values
 ('tenants','canonical tenant insert and metadata'),
 ('hotels','canonical inactive property insert and draft name update'),
 ('hotel_staff_access','existing owner identity insert and usage'),
 ('admin_users','existing platform identity metadata'),
 ('auth_sessions','existing authoritative session metadata'),
 ('hotel_profiles','new inactive property configuration'),
 ('hotel_feature_settings','new inactive property engineering settings'),
 ('hotel_notification_settings','new inactive property notifications kept off'),
 ('hotel_ordering_settings','new inactive property payment ordering safety'),
 ('rooms','explicit draft rooms and quota enforcement'),
 ('room_types','explicit draft room types'),
 ('menu_items','explicit draft menu items'),
 ('menu_categories','explicit draft menu categories kept unpublished'),
 ('restaurant_tables','tenant aggregate usage only'),
 ('orders','draft operational activity ownership probe only'),
 ('room_bookings','draft activity and unchanged room financial guard'),
 ('guest_stays','draft operational activity ownership probe only')
),
required_columns(relation,column_name,type_name) as(values
 ('admin_users','id','bigint'),
 ('admin_users','is_active','boolean'),
 ('auth_sessions','admin_user_id','bigint'),
 ('auth_sessions','id','uuid'),
 ('auth_sessions','latest_access_expires_at','timestamp with time zone'),
 ('auth_sessions','principal_type','text'),
 ('auth_sessions','property_id','bigint'),
 ('auth_sessions','refresh_expires_at','timestamp with time zone'),
 ('auth_sessions','revoked_at','timestamp with time zone'),
 ('auth_sessions','staff_access_id','bigint'),
 ('auth_sessions','tenant_id','uuid'),
 ('auth_sessions','version','bigint'),
 ('guest_stays','id','bigint'),
 ('guest_stays','property_id','bigint'),
 ('guest_stays','tenant_id','uuid'),
 ('hotel_feature_settings','enable_combined_billing','boolean'),
 ('hotel_feature_settings','enable_combined_reports','boolean'),
 ('hotel_feature_settings','enable_food_module','boolean'),
 ('hotel_feature_settings','enable_food_ordering','boolean'),
 ('hotel_feature_settings','enable_food_reports','boolean'),
 ('hotel_feature_settings','enable_room_booking','boolean'),
 ('hotel_feature_settings','enable_room_module','boolean'),
 ('hotel_feature_settings','enable_room_reports','boolean'),
 ('hotel_feature_settings','enable_room_service','boolean'),
 ('hotel_feature_settings','hotel_slug','text'),
 ('hotel_feature_settings','property_id','bigint'),
 ('hotel_feature_settings','tenant_id','uuid'),
 ('hotel_notification_settings','email_enabled','boolean'),
 ('hotel_notification_settings','hotel_slug','text'),
 ('hotel_notification_settings','notify_on_new_inquiry','boolean'),
 ('hotel_notification_settings','notify_on_new_order','boolean'),
 ('hotel_notification_settings','notify_on_new_reservation','boolean'),
 ('hotel_notification_settings','property_id','bigint'),
 ('hotel_notification_settings','tenant_id','uuid'),
 ('hotel_ordering_settings','cash_on_delivery_enabled','boolean'),
 ('hotel_ordering_settings','customer_ordering_enabled','boolean'),
 ('hotel_ordering_settings','enforce_table_master','boolean'),
 ('hotel_ordering_settings','hotel_slug','text'),
 ('hotel_ordering_settings','manual_upi_payment_enabled','boolean'),
 ('hotel_ordering_settings','property_id','bigint'),
 ('hotel_ordering_settings','secure_online_payment_enabled','boolean'),
 ('hotel_ordering_settings','staff_ordering_enabled','boolean'),
 ('hotel_ordering_settings','tenant_id','uuid'),
 ('hotel_ordering_settings','whatsapp_ordering_enabled','boolean'),
 ('hotel_profiles','hotel_name','text'),
 ('hotel_profiles','hotel_slug','text'),
 ('hotel_profiles','id','bigint'),
 ('hotel_profiles','location','jsonb'),
 ('hotel_profiles','property_id','bigint'),
 ('hotel_profiles','tenant_id','uuid'),
 ('hotel_staff_access','display_name','text'),
 ('hotel_staff_access','hotel_slug','text'),
 ('hotel_staff_access','id','bigint'),
 ('hotel_staff_access','is_active','boolean'),
 ('hotel_staff_access','kds_role','text'),
 ('hotel_staff_access','pin_hash','text'),
 ('hotel_staff_access','property_id','bigint'),
 ('hotel_staff_access','role','text'),
 ('hotel_staff_access','tenant_id','uuid'),
 ('hotels','id','bigint'),
 ('hotels','is_active','boolean'),
 ('hotels','name','text'),
 ('hotels','primary_domain','text'),
 ('hotels','slug','text'),
 ('hotels','subdomain','text'),
 ('hotels','tenant_id','uuid'),
 ('menu_categories','category_key','text'),
 ('menu_categories','hotel_slug','text'),
 ('menu_categories','id','bigint'),
 ('menu_categories','is_active','boolean'),
 ('menu_categories','is_published','boolean'),
 ('menu_categories','name','text'),
 ('menu_categories','property_id','bigint'),
 ('menu_categories','qr_enabled','boolean'),
 ('menu_categories','slug','text'),
 ('menu_categories','staff_enabled','boolean'),
 ('menu_categories','tenant_id','uuid'),
 ('menu_categories','website_enabled','boolean'),
 ('menu_items','category','text'),
 ('menu_items','hotel_slug','text'),
 ('menu_items','id','bigint'),
 ('menu_items','is_archived','boolean'),
 ('menu_items','is_available','boolean'),
 ('menu_items','item_id','text'),
 ('menu_items','name','text'),
 ('menu_items','price','numeric'),
 ('menu_items','property_id','bigint'),
 ('menu_items','tenant_id','uuid'),
 ('orders','id','bigint'),
 ('orders','property_id','bigint'),
 ('orders','tenant_id','uuid'),
 ('restaurant_tables','id','bigint'),
 ('restaurant_tables','property_id','bigint'),
 ('restaurant_tables','tenant_id','uuid'),
 ('room_bookings','booking_status','text'),
 ('room_bookings','check_out_date','date'),
 ('room_bookings','hotel_slug','text'),
 ('room_bookings','id','bigint'),
 ('room_bookings','property_id','bigint'),
 ('room_bookings','room_id','bigint'),
 ('room_bookings','tenant_id','uuid'),
 ('room_types','base_price','numeric(12,2)'),
 ('room_types','hotel_slug','text'),
 ('room_types','id','bigint'),
 ('room_types','is_active','boolean'),
 ('room_types','name','text'),
 ('room_types','property_id','bigint'),
 ('room_types','tenant_id','uuid'),
 ('rooms','base_price','numeric(12,2)'),
 ('rooms','capacity','integer'),
 ('rooms','hotel_slug','text'),
 ('rooms','id','bigint'),
 ('rooms','is_active','boolean'),
 ('rooms','property_id','bigint'),
 ('rooms','room_number','text'),
 ('rooms','room_type_id','bigint'),
 ('rooms','tenant_id','uuid'),
 ('rooms','title','text'),
 ('tenants','display_name','text'),
 ('tenants','id','uuid'),
 ('tenants','status','text'),
 ('tenants','tenant_key','text')
),
relation_catalog as(
 select e.name,e.purpose,c.oid,c.relkind,c.relowner,c.relrowsecurity,c.relforcerowsecurity,c.relpersistence
 from required_relations e left join pg_class c on c.oid=to_regclass('public.'||e.name)
),
actual_columns as(
 select r.name relation,r.oid relation_oid,a.attnum,a.attname,a.attnotnull,a.atthasdef,a.attidentity,a.attgenerated,
 format_type(a.atttypid,a.atttypmod) type_name,
 case when d.oid is not null then md5(pg_get_expr(d.adbin,d.adrelid,false))end default_fingerprint
 from relation_catalog r join pg_attribute a on a.attrelid=r.oid and a.attnum>0 and not a.attisdropped
 left join pg_attrdef d on d.adrelid=a.attrelid and d.adnum=a.attnum
),
role_names(name) as(
 select x from unnest(array['postgres','anon','authenticated','service_role','app_tenant_runtime',
 'app_tenant_rpc_owner','app_auth_rpc_owner','saas_control_owner']) x union select current_user::text
),
role_catalog as(
 select e.name,r.oid,r.rolcanlogin,r.rolsuper,r.rolinherit,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls
 from role_names e left join pg_roles r on r.rolname=e.name
),
trigger_catalog as(
 select t.*,r.name relation from pg_trigger t join relation_catalog r on r.oid=t.tgrelid where not t.tgisinternal
),
routine_catalog as(
 select distinct p.oid,p.proname,p.pronamespace,p.proowner,p.prosecdef,p.proleakproof,p.provolatile,p.proisstrict,p.proconfig,p.proacl,
 format('%I.%I(%s)',n.nspname,p.proname,pg_get_function_identity_arguments(p.oid)) identity
 from trigger_catalog t join pg_proc p on p.oid=t.tgfoid join pg_namespace n on n.oid=p.pronamespace
),
policy_catalog as(
 select p.*,r.name relation from pg_policy p join relation_catalog r on r.oid=p.polrelid
),
creator_roles(oid) as(
 select oid from role_catalog where oid is not null
 union select relowner from relation_catalog where relowner is not null
 union select proowner from routine_catalog
 union select oid from pg_roles where rolname=session_user
),
default_acl_catalog as(
 select d.*,owner.rolname role_name,n.nspname schema_name
 from pg_default_acl d join creator_roles c on c.oid=d.defaclrole join pg_roles owner on owner.oid=d.defaclrole
 left join pg_namespace n on n.oid=d.defaclnamespace
 where d.defaclnamespace=0 or n.nspname in('public','saas_control')
),
sequence_catalog as(
 select r.name,r.oid,case when exists(select 1 from actual_columns a where a.relation=r.name and a.attname='id')
 then pg_get_serial_sequence('public.'||r.name,'id') end sequence_name from relation_catalog r
),
inventory as(
 select '00_context' section,'execution' object_identity,jsonb_build_object(
 'scriptVersion','TASK8_COMPATIBILITY_PREFLIGHT_V2','capturedAt',current_timestamp,
 'database',current_database(),'role',current_user,'sessionRole',session_user,
 'serverVersion',current_setting('server_version'),'transactionReadOnly',current_setting('transaction_read_only'),
 'scope','CATALOG_ONLY_NO_BUSINESS_ROWS','constraintFingerprintFormat','pg_get_constraintdef(oid,true);search_path=pg_catalog,public',
 'expressionFingerprintFormat','pg_get_expr(node,relation,false);search_path=pg_catalog,public',
 'sourceBinding','SOURCE_WHITELIST_V2_NO_QUERY_SIGNATURE') details
 union all
 select 'required_relation','public.'||name,jsonb_build_object('present',oid is not null,'purpose',purpose,'kind',relkind,
 'owner',case when oid is not null then pg_get_userbyid(relowner) end,'rls',relrowsecurity,'forceRls',relforcerowsecurity,
 'persistence',relpersistence) from relation_catalog
 union all
 select 'required_column','public.'||e.relation||'.'||e.column_name,
 jsonb_build_object('present',a.attnum is not null,'expectedType',e.type_name,'actualType',a.type_name,
 'matches',coalesce(a.type_name=e.type_name,false),'notNull',a.attnotnull,'defaultPresent',a.atthasdef,
 'defaultFingerprint',a.default_fingerprint,'identity',a.attidentity,'generated',a.attgenerated)
 from required_columns e left join actual_columns a on a.relation=e.relation and a.attname=e.column_name
 union all
 select 'column','public.'||relation||'.'||attname,jsonb_build_object('position',attnum,'type',type_name,
 'notNull',attnotnull,'defaultPresent',atthasdef,'defaultFingerprint',default_fingerprint,'identity',attidentity,'generated',attgenerated)
 from actual_columns
 union all
 select 'policy','public.'||p.relation||'.'||p.polname,jsonb_build_object('relation','public.'||p.relation,
 'name',p.polname,'command',p.polcmd,'permissive',p.polpermissive,
 'roles',array(select case when role_oid=0 then 'PUBLIC' else role.rolname::text end
 from unnest(p.polroles)role_oid left join pg_roles role on role.oid=role_oid
 order by case when role_oid=0 then 'PUBLIC' else role.rolname::text end),
 'usingPresent',p.polqual is not null,'checkPresent',p.polwithcheck is not null,
 'usingFingerprint',case when p.polqual is not null then md5(pg_get_expr(p.polqual,p.polrelid,false))end,
 'checkFingerprint',case when p.polwithcheck is not null then md5(pg_get_expr(p.polwithcheck,p.polrelid,false))end)
 from policy_catalog p
 union all
 select 'default_acl_scope','relevant_creators',jsonb_build_object(
 'creatorRoles',array(select r.rolname::text from creator_roles c join pg_roles r on r.oid=c.oid order by r.rolname),
 'schemas',jsonb_build_array('GLOBAL','public','saas_control'),'objectTypes','ALL_STORED_TYPES',
 'storedDefaultAclRows',(select count(*)from default_acl_catalog),
 'interpretation','Missing stored rows do not establish absence of PostgreSQL built-in defaults or inherited grants.')
 union all
 select 'default_acl',format('%I/%s/%s',d.role_name,coalesce(d.schema_name,'GLOBAL'),d.defaclobjtype),
 jsonb_build_object('role',d.role_name,'schema',coalesce(d.schema_name,'GLOBAL'),'objectType',d.defaclobjtype,
 'storedEntryCount',cardinality(d.defaclacl),'aclFingerprint',md5(d.defaclacl::text))
 from default_acl_catalog d
 union all
 select 'default_acl_grant',format('%I/%s/%s/%I/%I/%s',d.role_name,coalesce(d.schema_name,'GLOBAL'),
 d.defaclobjtype,coalesce(grantee.rolname,'PUBLIC'),grantor.rolname,acl.privilege_type),
 jsonb_build_object('role',d.role_name,'schema',coalesce(d.schema_name,'GLOBAL'),'objectType',d.defaclobjtype,
 'grantee',coalesce(grantee.rolname,'PUBLIC'),'grantor',grantor.rolname,'privilege',acl.privilege_type,'grantable',acl.is_grantable)
 from default_acl_catalog d cross join lateral aclexplode(d.defaclacl)acl
 left join pg_roles grantee on grantee.oid=acl.grantee join pg_roles grantor on grantor.oid=acl.grantor
 union all
 select 'constraint','public.'||r.name||'.'||c.conname,jsonb_build_object('type',c.contype,
 'validated',c.convalidated,'deferrable',c.condeferrable,'initiallyDeferred',c.condeferred,
 'columns',array(select a.attname::text from unnest(c.conkey)with ordinality k(attnum,position)
 join pg_attribute a on a.attrelid=c.conrelid and a.attnum=k.attnum order by k.position),
 'referencedRelation',case when c.confrelid<>0 then c.confrelid::regclass::text end,
 'referencedColumns',array(select a.attname::text from unnest(c.confkey)with ordinality k(attnum,position)
 join pg_attribute a on a.attrelid=c.confrelid and a.attnum=k.attnum order by k.position),
 'matchType',c.confmatchtype,'onUpdate',c.confupdtype,'onDelete',c.confdeltype,
 'fingerprint',md5(pg_get_constraintdef(c.oid,true)),'fingerprintFormat','pg_get_constraintdef(oid,true)')
 from relation_catalog r join pg_constraint c on c.conrelid=r.oid
 union all
 select 'unique_index','public.'||idx.relname,jsonb_build_object('relation','public.'||r.name,
 'unique',i.indisunique,'primary',i.indisprimary,'valid',i.indisvalid,'ready',i.indisready,
 'live',i.indislive,'immediate',i.indimmediate,'keyAttributeCount',i.indnkeyatts,
 'attributeCount',i.indnatts,'predicatePresent',i.indpred is not null,
 'keyColumns',array(select a.attname::text from unnest(i.indkey::smallint[])with ordinality k(attnum,position)
 left join pg_attribute a on a.attrelid=i.indrelid and a.attnum=k.attnum where k.position<=i.indnkeyatts order by k.position),
 'expressionPresent',0=any(i.indkey::smallint[]),'fingerprint',md5(pg_get_indexdef(i.indexrelid,0,true)),
 'predicateFingerprint',case when i.indpred is not null then md5(pg_get_expr(i.indpred,i.indrelid,true)) end)
 from relation_catalog r join pg_index i on i.indrelid=r.oid join pg_class idx on idx.oid=i.indexrelid
 where i.indisunique
 union all
 select 'trigger','public.'||t.relation||'.'||t.tgname,jsonb_build_object('enabled',t.tgenabled,
 'typeBits',t.tgtype,'argumentCount',t.tgnargs,'constraintTrigger',t.tgconstraint<>0,
 'routine',p.identity,'routineFingerprint',md5(pg_get_functiondef(p.oid)),
 'fingerprint',md5(pg_get_triggerdef(t.oid,true)))
 from trigger_catalog t join routine_catalog p on p.oid=t.tgfoid
 union all
 select 'routine',p.identity,jsonb_build_object('owner',pg_get_userbyid(p.proowner),
 'securityDefiner',p.prosecdef,'leakproof',p.proleakproof,'volatility',p.provolatile,
 'strict',p.proisstrict,'searchPath',(select substr(s,13)from unnest(p.proconfig)s where s like 'search_path=%'),
 'fingerprint',md5(pg_get_functiondef(p.oid)),'aclFingerprint',md5(coalesce(p.proacl::text,'POSTGRESQL_DEFAULT_ACL')))
 from routine_catalog p
 union all
 select 'routine_access',r.name||'/'||p.identity,jsonb_build_object('rolePresent',r.oid is not null,
 'execute',case when r.oid is not null then has_function_privilege(r.oid,p.oid,'EXECUTE')else false end)
 from routine_catalog p cross join role_catalog r
 union all
 select 'routine_grant',p.identity||'/'||coalesce(grantee.rolname,'PUBLIC')||'/'||grantor.rolname||'/'||acl.privilege_type,
 jsonb_build_object('grantee',coalesce(grantee.rolname,'PUBLIC'),'grantor',grantor.rolname,
 'privilege',acl.privilege_type,'grantable',acl.is_grantable)
 from routine_catalog p cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner)))acl
 left join pg_roles grantee on grantee.oid=acl.grantee join pg_roles grantor on grantor.oid=acl.grantor
 union all
 select 'role',name,jsonb_build_object('present',oid is not null,'login',rolcanlogin,'superuser',rolsuper,
 'inherit',rolinherit,'createDb',rolcreatedb,'createRole',rolcreaterole,'replication',rolreplication,'bypassRls',rolbypassrls)
 from role_catalog
 union all
 select 'membership',member.rolname||' -> '||target.rolname||'/'||grantor.rolname,
 jsonb_build_object('member',member.rolname,'target',target.rolname,'grantor',grantor.rolname,
 'admin',m.admin_option,'inherit',m.inherit_option,'set',m.set_option,
 'operatorCanSetTarget',pg_has_role(current_user,target.oid,'SET'))
 from pg_auth_members m join pg_roles member on member.oid=m.member join pg_roles target on target.oid=m.roleid
 join pg_roles grantor on grantor.oid=m.grantor
 where member.rolname in(select name from role_names)or target.rolname in(select name from role_names)
 union all
 select 'operator','current',jsonb_build_object('role',current_user,'sessionRole',session_user,
 'superuser',r.rolsuper,'bypassRls',r.rolbypassrls,'createRole',r.rolcreaterole,'createDb',r.rolcreatedb,
 'databaseCreate',has_database_privilege(current_user,current_database(),'CREATE'),
 'publicSchemaCreate',has_schema_privilege(current_user,'public','CREATE'),
 'publicSchemaUsage',has_schema_privilege(current_user,'public','USAGE'),
 'canSetSaasOwner',case when owner.oid is not null then pg_has_role(current_user,owner.oid,'SET') end,
 'createroleSelfGrant',current_setting('createrole_self_grant',true))
 from pg_roles r left join pg_roles owner on owner.rolname='saas_control_owner'where r.rolname=current_user
 union all
 select 'schema_access',r.name||'/public',jsonb_build_object('rolePresent',r.oid is not null,
 'usage',case when r.oid is not null then has_schema_privilege(r.oid,'public','USAGE')else false end,
 'create',case when r.oid is not null then has_schema_privilege(r.oid,'public','CREATE')else false end)
 from role_catalog r
 union all
 select 'table_access',r.name||'/public.'||t.name,jsonb_build_object('rolePresent',r.oid is not null,
 'select',case when r.oid is not null and t.oid is not null then has_table_privilege(r.oid,t.oid,'SELECT')else false end,
 'insert',case when r.oid is not null and t.oid is not null then has_table_privilege(r.oid,t.oid,'INSERT')else false end,
 'update',case when r.oid is not null and t.oid is not null then has_table_privilege(r.oid,t.oid,'UPDATE')else false end,
 'delete',case when r.oid is not null and t.oid is not null then has_table_privilege(r.oid,t.oid,'DELETE')else false end,
 'truncate',case when r.oid is not null and t.oid is not null then has_table_privilege(r.oid,t.oid,'TRUNCATE')else false end,
 'references',case when r.oid is not null and t.oid is not null then has_table_privilege(r.oid,t.oid,'REFERENCES')else false end,
 'trigger',case when r.oid is not null and t.oid is not null then has_table_privilege(r.oid,t.oid,'TRIGGER')else false end)
 from relation_catalog t cross join role_catalog r
 union all
 select 'column_access',r.name||'/public.'||a.relation||'.'||a.attname,jsonb_build_object('rolePresent',r.oid is not null,
 'select',case when r.oid is not null then has_column_privilege(r.oid,a.relation_oid,a.attnum,'SELECT')else false end,
 'insert',case when r.oid is not null then has_column_privilege(r.oid,a.relation_oid,a.attnum,'INSERT')else false end,
 'update',case when r.oid is not null then has_column_privilege(r.oid,a.relation_oid,a.attnum,'UPDATE')else false end,
 'references',case when r.oid is not null then has_column_privilege(r.oid,a.relation_oid,a.attnum,'REFERENCES')else false end)
 from actual_columns a cross join role_catalog r
 union all
 select 'sequence','public.'||s.name,jsonb_build_object('relationPresent',s.oid is not null,
 'idColumnPresent',exists(select 1 from actual_columns a where a.relation=s.name and a.attname='id'),
 'sequence',s.sequence_name,'sequencePresent',seq.oid is not null,
 'sequenceOwner',case when seq.oid is not null then pg_get_userbyid(seq.relowner)end,
 'idIdentity',(select attidentity from actual_columns a where a.relation=s.name and a.attname='id'),
 'idDefaultPresent',(select atthasdef from actual_columns a where a.relation=s.name and a.attname='id'))
 from sequence_catalog s left join pg_class seq on seq.oid=to_regclass(s.sequence_name)
 union all
 select 'task8_namespace','saas_control',jsonb_build_object('alreadyExists',n.oid is not null,
 'owner',case when n.oid is not null then pg_get_userbyid(n.nspowner)end)
 from (values(1))v(x)left join pg_namespace n on n.nspname='saas_control'
),
section_counts as(select section,count(*)n from inventory group by section),
sentinel as(
 select 'zz_sentinel'::text section,'complete'::text object_identity,jsonb_build_object(
 'scriptVersion','TASK8_COMPATIBILITY_PREFLIGHT_V2','inventoryRows',(select count(*)from inventory),
 'totalRows',(select count(*)+1 from inventory),'requiredRelations',(select count(*)from required_relations),
 'requiredColumns',(select count(*)from required_columns),
 'sectionCounts',(select jsonb_object_agg(section,n order by section)from section_counts),
 'transactionReadOnly',current_setting('transaction_read_only'),'noBusinessRows',true)details
)
select section,object_identity,details from inventory
union all select section,object_identity,details from sentinel
order by section,object_identity;
commit;

