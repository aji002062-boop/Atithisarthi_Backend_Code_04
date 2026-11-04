-- Read-only metadata/aggregates only; no business rows or external side effects.
-- Run after the separate disabled support expansion, for preservation review.
begin isolation level repeatable read read only;
set local lock_timeout='2s';
set local statement_timeout='15s';
with
names(name) as (values('order_support_requests'),('orders'),('hotels'),('notification_events')),
roles(name) as (values('anon'),('authenticated'),('service_role'),('app_tenant_runtime'),('app_tenant_rpc_owner')),
expected(tab,col,typ) as (
  select 'order_support_requests',x.col,x.typ from (values('id','bigint'),('tenant_id','uuid'),('property_id','bigint'),('hotel_slug','text'),('hotel_name','text'),('order_id','text'),('table_number','text'),('request_type','text'),('status','text'),('order_status','text'),('message','text'),('source','text'),('metadata','jsonb'),('created_at','timestamp with time zone'),('updated_at','timestamp with time zone')) x(col,typ)
  union all select 'orders',x.col,x.typ from (values('id','bigint'),('tenant_id','uuid'),('property_id','bigint'),('hotel_slug','text')) x(col,typ)
), rows as (
  select 'context'::text section,'execution'::text object_identity,jsonb_build_object('script','TASK7D_SUPPORT_SOURCE_AFTER_EXPAND_V1','scope','METADATA_AND_AGGREGATES_ONLY','captured_at',clock_timestamp(),'transaction_read_only',current_setting('transaction_read_only'),'server_version',current_setting('server_version')) details
  union all select 'relation','public.'||n.name,jsonb_build_object('present',c.oid is not null,'owner',pg_get_userbyid(c.relowner),'rls_enabled',c.relrowsecurity,'force_rls',c.relforcerowsecurity,
    'columns',(select jsonb_agg(jsonb_build_object('name',a.attname,'type',format_type(a.atttypid,a.atttypmod),'not_null',a.attnotnull) order by a.attnum) from pg_attribute a where a.attrelid=c.oid and a.attnum>0 and not a.attisdropped),
    'policy_count',(select count(*) from pg_policy p where p.polrelid=c.oid))
    from names n left join pg_class c on c.oid=to_regclass('public.'||n.name)
  union all select 'policy','public.'||n.name||':'||p.polname,jsonb_build_object('command',p.polcmd,'roles',(select jsonb_agg(r.rolname order by r.rolname) from pg_roles r where r.oid=any(p.polroles)),
    'permissive',p.polpermissive,'using_md5',md5(coalesce(pg_get_expr(p.polqual,p.polrelid),'')),'check_md5',md5(coalesce(pg_get_expr(p.polwithcheck,p.polrelid),''))) from names n join pg_policy p on p.polrelid=to_regclass('public.'||n.name)
  union all select 'table_grant','public.'||n.name||':'||r.name,jsonb_build_object('select',has_table_privilege(r.name,'public.'||n.name,'SELECT'),'insert',has_table_privilege(r.name,'public.'||n.name,'INSERT'),'update',has_table_privilege(r.name,'public.'||n.name,'UPDATE'),'delete',has_table_privilege(r.name,'public.'||n.name,'DELETE')) from names n cross join roles r
  union all select 'role',r.rolname,jsonb_build_object('login',r.rolcanlogin,'superuser',r.rolsuper,'bypass_rls',r.rolbypassrls,'inherit',r.rolinherit,'create_db',r.rolcreatedb,'create_role',r.rolcreaterole,'replication',r.rolreplication,'public_schema_create',has_schema_privilege(r.rolname,'public','CREATE')) from pg_roles r where r.rolname in ('app_tenant_runtime','app_tenant_rpc_owner')
  union all select 'trigger','public.'||n.name||':'||t.tgname,jsonb_build_object('enabled',t.tgenabled,'definition_md5',md5(pg_get_triggerdef(t.oid,true)),'function_identity',t.tgfoid::regprocedure::text,'function_definition_md5',md5(pg_get_functiondef(t.tgfoid))) from names n join pg_trigger t on t.tgrelid=to_regclass('public.'||n.name) where not t.tgisinternal
  union all select 'sequence','public.order_support_requests.id',jsonb_build_object('present',pg_get_serial_sequence('public.order_support_requests','id') is not null,'runtime_usage',coalesce(has_sequence_privilege('app_tenant_runtime',pg_get_serial_sequence('public.order_support_requests','id'),'USAGE'),false))
  union all select 'check','source_types_match',jsonb_build_object('passed',not exists(select 1 from expected e left join pg_attribute a on a.attrelid=to_regclass('public.'||e.tab) and a.attname=e.col and not a.attisdropped where a.attnum is null or format_type(a.atttypid,a.atttypmod)<>e.typ or ((e.tab='order_support_requests' or e.col in ('id','tenant_id','property_id')) and not a.attnotnull)))
  union all select 'check','business_force_rls_postgres_owned',jsonb_build_object('passed',not exists(select 1 from names n left join pg_class c on c.oid=to_regclass('public.'||n.name) where c.oid is null or pg_get_userbyid(c.relowner)<>'postgres' or not c.relrowsecurity or not c.relforcerowsecurity))
  union all select 'check','support_expansion_present',jsonb_build_object('passed',to_regclass('public.task7d_support_notification_control') is not null and to_regclass('public.task7d_support_notification_intents') is not null and (select count(*)=7 from pg_proc where pronamespace='public'::regnamespace and proname in ('task7d_create_support_source_with_intent','task7d_record_support_notification_intent','task7d_support_notification_producer_preflight','task7d_configure_support_notification_intents','task7d_support_notification_readiness','task7d_list_support_notification_intents','task7d_ack_support_notification_intent')) and (select count(*)=1 from pg_trigger where tgrelid=to_regclass('public.order_support_requests') and tgname='task7d_support_intent_capture' and tgenabled='O' and tgtype=5 and tgfoid=to_regprocedure('public.task7d_record_support_notification_intent()')))
  union all select 'check','shared_gate_disabled',jsonb_build_object('passed',count(*)=1 and bool_and(not enabled)) from public.task7d_notification_worker_control
  union all select 'queue_metric','support_requests_total',jsonb_build_object('count',count(*)) from public.order_support_requests
  union all select 'queue_metric','support_notifications_total',jsonb_build_object('count',count(*)) from public.notification_events where source_type='support_request'
)
select section,object_identity,details from rows order by section,object_identity;
commit;
