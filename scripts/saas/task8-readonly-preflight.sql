-- Task 8 candidate preflight. READ ONLY. No business rows, credentials, routine
-- bodies, sessions, raw policy expressions or private provider values returned.
-- Local disposable use now; an operator may review separately for a named
-- staging environment. This is not permission to apply the local candidate.
begin isolation level repeatable read read only;
set local lock_timeout='2s';
set local statement_timeout='30s';
with expected(relation,column_name,type_name) as(values
 ('tenants','id','uuid'),('tenants','tenant_key','text'),('tenants','display_name','text'),('tenants','status','text'),
 ('hotels','id','bigint'),('hotels','tenant_id','uuid'),('hotels','slug','text'),('hotels','name','text'),('hotels','is_active','boolean'),
 ('hotels','primary_domain','text'),('hotels','subdomain','text'),
 ('hotel_staff_access','id','bigint'),('hotel_staff_access','tenant_id','uuid'),('hotel_staff_access','property_id','bigint'),
 ('hotel_staff_access','hotel_slug','text'),('hotel_staff_access','display_name','text'),('hotel_staff_access','role','text'),
 ('hotel_staff_access','kds_role','text'),('hotel_staff_access','pin_hash','text'),('hotel_staff_access','is_active','boolean'),
 ('admin_users','id','bigint'),('admin_users','is_active','boolean'),
 ('auth_sessions','id','uuid'),('auth_sessions','version','bigint'),('auth_sessions','principal_type','text'),
 ('auth_sessions','admin_user_id','bigint'),('auth_sessions','staff_access_id','bigint'),('auth_sessions','tenant_id','uuid'),
 ('auth_sessions','property_id','bigint'),('auth_sessions','revoked_at','timestamp with time zone'),
 ('auth_sessions','refresh_expires_at','timestamp with time zone'),('auth_sessions','latest_access_expires_at','timestamp with time zone'),
 ('hotel_profiles','hotel_name','text'),('hotel_profiles','location','jsonb'),
 ('rooms','room_number','text'),('rooms','title','text'),('rooms','capacity','integer'),('rooms','base_price','numeric(12,2)'),
 ('menu_items','item_id','text'),('menu_items','name','text'),('menu_items','category','text'),('menu_items','price','numeric'),
 ('menu_categories','category_key','text'),('menu_categories','slug','text'),
 ('hotel_feature_settings','enable_food_module','boolean'),('hotel_feature_settings','enable_room_module','boolean'),
 ('hotel_ordering_settings','secure_online_payment_enabled','boolean'),('hotel_ordering_settings','cash_on_delivery_enabled','boolean'),
 ('hotel_notification_settings','email_enabled','boolean')
), columns as(
 select e.*,a.attnotnull,pg_catalog.format_type(a.atttypid,a.atttypmod) actual_type
 from expected e left join pg_catalog.pg_attribute a on a.attrelid=to_regclass('public.'||e.relation)
 and a.attname=e.column_name and a.attnum>0 and not a.attisdropped
), inventory as (
select 'column_shape' section,'public.'||relation||'.'||column_name object_identity,
 jsonb_build_object('expectedType',type_name,'actualType',actual_type,'matches',actual_type=type_name,'notNull',attnotnull) details
from columns
union all
select 'ownership_constraint' section,n.nspname||'.'||r.relname||'.'||c.conname object_identity,
 jsonb_build_object('type',c.contype,'validated',c.convalidated,'columnCount',cardinality(c.conkey),
 'referencedRelation',case when c.confrelid<>0 then c.confrelid::regclass::text else null end,
 'fingerprint',md5(pg_get_constraintdef(c.oid))) details
from pg_constraint c join pg_class r on r.oid=c.conrelid join pg_namespace n on n.oid=r.relnamespace
where n.nspname='public' and r.relname in('tenants','hotels','hotel_staff_access','auth_sessions')
union all
select 'role' section,rolname object_identity,jsonb_build_object('login',rolcanlogin,'superuser',rolsuper,
 'bypassRls',rolbypassrls,'inherit',rolinherit,'createRole',rolcreaterole,'createDb',rolcreatedb,'replication',rolreplication) details
from pg_roles where rolname in('app_tenant_runtime','saas_control_owner')
union all
select 'membership' section,member.rolname||' -> '||target.rolname object_identity,
 jsonb_build_object('admin',m.admin_option,'inherit',m.inherit_option,'set',m.set_option) details
from pg_auth_members m join pg_roles member on member.oid=m.member join pg_roles target on target.oid=m.roleid
where member.rolname in('app_tenant_runtime','saas_control_owner') or target.rolname in('app_tenant_runtime','saas_control_owner')
union all
select 'relation_security' section,'public.'||c.relname object_identity,
 jsonb_build_object('rls',c.relrowsecurity,'forceRls',c.relforcerowsecurity,'owner',pg_get_userbyid(c.relowner)) details
from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public'
and c.relname in('tenants','hotels','hotel_staff_access','auth_sessions','admin_users','rooms','menu_items','menu_categories',
 'hotel_profiles','hotel_feature_settings','hotel_ordering_settings','hotel_notification_settings')
union all
select 'sequence_presence' section,'public.'||r.relname object_identity,
 jsonb_build_object('sequencePresent',pg_get_serial_sequence('public.'||r.relname,'id') is not null) details
from pg_class r join pg_namespace n on n.oid=r.relnamespace where n.nspname='public'
and r.relname in('hotels','hotel_staff_access','rooms','menu_items','menu_categories','hotel_profiles')
union all
select 'task8_namespace' section,'saas_control' object_identity,
 jsonb_build_object('alreadyExists',to_regnamespace('saas_control') is not null,'instruction','Existing namespace requires independent drift review; candidate is intentionally not rerunnable.') details
union all
select '00_context','execution',jsonb_build_object('scriptVersion','TASK8_PREFLIGHT_V1','capturedAt',current_timestamp,
 'database',current_database(),'role',current_user,'serverVersion',current_setting('server_version'),
 'transactionReadOnly',current_setting('transaction_read_only'),'scope','CATALOG_ONLY_NO_BUSINESS_ROWS')
)
select section,object_identity,details from inventory order by section,object_identity;
commit;
