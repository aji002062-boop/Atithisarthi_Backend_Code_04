-- Corrected read-only diagnostic: bind each original owner, body size and EXEC profile.
-- No financial function, ownership, schema, grants, control or data is changed.
-- Read-only disabled paid-schema verification; no financial or sender invocation.
begin transaction isolation level repeatable read read only;
set local lock_timeout='2s';set local statement_timeout='10s';
with tables(name)as(values('task7d_paid_order_notification_control'),('task7d_paid_order_notification_intents')),
roles(name)as(values('anon'),('authenticated'),('service_role'),('app_tenant_runtime'),('app_tenant_rpc_owner')),
functions(signature,definer,kind)as(values
 ('task7d_configure_paid_order_notification_intents(boolean)',false,'operator'),
 ('task7d_finalize_captured_payment_with_intent(uuid,text,text,text,text,bigint,text,text,text,text)',true,'service'),
 ('task7d_paid_order_delivery_admission(bigint,uuid,bigint,text,text)',true,'service'),
 ('task7d_paid_order_notification_readiness()',true,'service'),
 ('task7d_list_paid_order_notification_intents(integer)',true,'service'),
 ('task7d_ack_paid_order_notification_intent(bigint)',true,'service')),
legacy_functions(signature,expected_owner,definer,path,expected_md5,expected_bytes,expected_execute_roles)as(values
 ('finalize_captured_payment(uuid,text,text,text,text,bigint,text,text,text,text)','postgres',true,'public, pg_temp','43d7d6822f8e0f55764319a6326d60c0',3493,'{"anon":false,"service_role":true,"authenticated":false,"app_tenant_runtime":false,"app_tenant_rpc_owner":false}'::jsonb),
 ('task3c_inherit_payment_owner()','postgres',true,'pg_catalog, public','a39085285cc92dfe82f9e11d5d121f11',1541,'{"anon":false,"service_role":true,"authenticated":false,"app_tenant_runtime":false,"app_tenant_rpc_owner":false}'::jsonb),
 ('task5_inherit_payment_attempt_credential()','postgres',false,'pg_catalog, public','7d1ede111a10c82b1bbad948d9361525',711,'{"anon":false,"service_role":true,"authenticated":false,"app_tenant_runtime":false,"app_tenant_rpc_owner":false}'::jsonb),
 ('task5_guard_payment_intent_gateway_binding()','app_tenant_rpc_owner',true,'pg_catalog, public','71064926b2d0e722725144b806400875',1698,'{"anon":false,"service_role":false,"authenticated":false,"app_tenant_runtime":false,"app_tenant_rpc_owner":true}'::jsonb)),
tmeta as(select t.name,c.oid,pg_get_userbyid(c.relowner)owner,c.relrowsecurity,c.relforcerowsecurity,(select count(*)from pg_policy p where p.polrelid=c.oid)policies from tables t left join pg_class c on c.oid=to_regclass('public.'||t.name)),
fmeta as(select f.*,p.oid,pg_get_userbyid(p.proowner)owner,p.prosecdef,p.proconfig,md5(pg_get_functiondef(p.oid))definition_md5 from functions f left join pg_proc p on p.oid=to_regprocedure('public.'||f.signature)),
lfmeta as(select f.*,p.oid,pg_get_userbyid(p.proowner)owner,p.prosecdef,p.proconfig,md5(pg_get_functiondef(p.oid))definition_md5,octet_length(pg_get_functiondef(p.oid))definition_bytes,(select jsonb_object_agg(r.name,has_function_privilege(r.name,p.oid,'EXECUTE'))from roles r)execute_roles from legacy_functions f left join pg_proc p on p.oid=to_regprocedure('public.'||f.signature)),
prior_controls as(select enabled,min_event_id,activated_at,null::bigint source_floor from public.task7d_notification_worker_control union all select enabled,min_event_id,activated_at,support_request_floor from public.task7d_support_notification_control union all select enabled,min_event_id,activated_at,testimonial_floor from public.task7d_testimonial_notification_control union all select enabled,min_event_id,activated_at,staff_round_floor from public.task7d_staff_round_notification_control),
checks(name,passed)as(
 select 'two_private_force_rls_tables',count(*)=2 and coalesce(bool_and(oid is not null and owner='postgres' and relrowsecurity and relforcerowsecurity and policies=0),false)from tmeta
 union all select 'private_tables_denied_to_runtime_roles',coalesce(bool_and(not has_table_privilege(r.name,t.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')),false)from tmeta t cross join roles r
 union all select 'six_fixed_path_postgres_routines',count(*)=6 and coalesce(bool_and(oid is not null and owner='postgres' and prosecdef=definer and proconfig=array['search_path=pg_catalog, public']),false)from fmeta
 union all select 'routine_role_contract',coalesce(bool_and(has_function_privilege(r.name,f.oid,'EXECUTE')=(f.kind='service'and r.name='service_role')),false)from fmeta f cross join roles r
 union all select 'tenant_roles_restricted_no_schema_create',count(*)=2 and coalesce(bool_and(not rolsuper and not rolbypassrls and not rolinherit and not rolcreatedb and not rolcreaterole and not rolreplication and(rolname<>'app_tenant_rpc_owner'or not rolcanlogin)and not has_schema_privilege(rolname,'public','CREATE')),false)from pg_roles where rolname in('app_tenant_runtime','app_tenant_rpc_owner')
 union all select 'control_disabled_no_floor',count(*)=1 and coalesce(bool_and(not enabled and min_event_id is null and activated_at is null and schema_version=1),false)from public.task7d_paid_order_notification_control
 union all select 'no_intents_or_backfill',not exists(select 1 from public.task7d_paid_order_notification_intents)
 union all select 'four_prior_controls_pristine',count(*)=4 and coalesce(bool_and(not enabled and min_event_id is null and activated_at is null and source_floor is null),false)from prior_controls
 union all select 'four_original_financial_routines_unchanged',count(*)=4 and coalesce(bool_and(oid is not null and owner=expected_owner and prosecdef=definer and proconfig=array['search_path='||path]and definition_md5=expected_md5 and definition_bytes=expected_bytes and execute_roles=expected_execute_roles),false)from lfmeta
 union all select 'original_finalizer_service_only',coalesce(bool_and(has_function_privilege(r.name,'public.finalize_captured_payment(uuid,text,text,text,text,bigint,text,text,text,text)','EXECUTE')=(r.name='service_role')),false)from roles r
 union all select 'payment_source_uuid_ids_preserved',count(*)=2 and coalesce(bool_and(a.atttypid='uuid'::regtype and a.attnotnull and a.atthasdef),false)from(values('payment_intents'),('payment_attempts'))e(name)left join pg_attribute a on a.attrelid=to_regclass('public.'||e.name)and a.attname='id'and not a.attisdropped
 union all select 'no_paid_business_triggers_added',not exists(select 1 from pg_trigger t join pg_proc p on p.oid=t.tgfoid where not t.tgisinternal and p.proname like 'task7d_paid_order%')
),rows(section,object_identity,details)as(
 select 'context'::text,'execution'::text,jsonb_build_object('scope','METADATA_AND_AGGREGATES_ONLY','script','TASK7D_PAID_ORDER_OUTBOX_VERIFY_V2','captured_at',current_timestamp,'server_version',current_setting('server_version'),'transaction_read_only',current_setting('transaction_read_only'))
 union all select 'check',name,jsonb_build_object('passed',passed)from checks
 union all select 'relation','public.'||name,jsonb_build_object('present',oid is not null,'owner',owner,'rls_enabled',relrowsecurity,'force_rls',relforcerowsecurity,'policy_count',policies)from tmeta
 union all select 'routine','public.'||signature,jsonb_build_object('present',oid is not null,'owner',owner,'security_definer',prosecdef,'configuration',proconfig,'definition_md5',definition_md5)from fmeta
 union all select 'legacy_routine','public.'||signature,jsonb_build_object('present',oid is not null,'owner',owner,'security_definer',prosecdef,'configuration',proconfig,'definition_md5',definition_md5,'definition_bytes',definition_bytes,'execute_roles',execute_roles)from lfmeta
 union all select 'queue_metric','payment_intents_total',jsonb_build_object('count',count(*))from public.payment_intents
 union all select 'queue_metric','accepted_payment_attempts_total',jsonb_build_object('count',count(*))from public.payment_attempts where accepted
 union all select 'queue_metric','paid_linked_orders_total',jsonb_build_object('count',count(distinct o.id))from public.orders o join public.payment_intents p on p.business_order_id=o.id::text and p.hotel_slug=o.hotel_slug and p.tenant_id=o.tenant_id and p.property_id=o.property_id where lower(coalesce(o.payment_status,''))='paid'
)
select section,object_identity,details from rows order by section,object_identity;
commit;
