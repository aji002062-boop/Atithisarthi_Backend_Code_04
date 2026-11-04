-- Read-only source preservation after disabled testimonial expansion.
-- No source rows, recipients, credentials or environment settings are returned.
-- Legacy routine text is returned only for the two known fingerprints below.
begin transaction isolation level repeatable read read only;
set local lock_timeout='2s';
set local statement_timeout='15s';
with
names(name) as (values('testimonials'),('hotels'),('notification_events')),
roles(name) as (values('anon'),('authenticated'),('service_role'),('app_tenant_runtime'),('app_tenant_rpc_owner')),
expected_columns(name,typ) as (values
  ('id','bigint'),('hotel_slug','text'),('guest_name','text'),('guest_role','text'),('review_text','text'),
  ('star_rating','integer'),('avatar_url','text'),('sort_order','integer'),('is_active','boolean'),
  ('is_archived','boolean'),('is_approved','boolean'),('created_at','timestamp with time zone'),
  ('updated_at','timestamp with time zone'),('tenant_id','uuid'),('property_id','bigint')),
expected_functions(signature,definition_md5,configuration) as (values
  ('record_operational_notification_event()','a04b5200a7fcf2adc64bf93af3a4fb56',array['search_path=public']),
  ('task3c_apply_canonical_owner()','f3bf8d131fc8632b18025478a551816e',array['search_path=pg_catalog, public'])),
fmeta as materialized (
  select e.signature,e.definition_md5 expected_md5,e.configuration expected_configuration,p.oid,p.prokind,p.prosecdef,p.proconfig,
    p.prorettype,pg_get_userbyid(p.proowner) owner,
    case when p.prokind='f' then pg_get_functiondef(p.oid) end definition
  from expected_functions e left join pg_proc p on p.oid=to_regprocedure('public.'||e.signature)
),
legacy_triggers(name,definition_md5,tgtype,tgnargs,function_signature) as (values
  ('trg_testimonials_notification_event','281ad2cde931d2d3917689173c0e5cf5',5,0,'record_operational_notification_event()'),
  ('task3c_owner_trg_9c514e654794','a00d6dc702b03452e94357100189c359',23,1,'task3c_apply_canonical_owner()')),
controls as (
  select 'shared'::text name,enabled,min_event_id,activated_at,schema_version,null::bigint source_floor
    from public.task7d_notification_worker_control where singleton
  union all select 'support',enabled,min_event_id,activated_at,schema_version,support_request_floor
    from public.task7d_support_notification_control where singleton
),
checks(name,passed) as (
  select 'three_business_relations_postgres_force_rls',not exists(
    select 1 from names n left join pg_class c on c.oid=to_regclass('public.'||n.name)
    where c.oid is null or pg_get_userbyid(c.relowner)<>'postgres' or not c.relrowsecurity or not c.relforcerowsecurity)
  union all select 'fifteen_testimonial_columns_match',
    (select count(*)=15 from pg_attribute where attrelid=to_regclass('public.testimonials') and attnum>0 and not attisdropped)
    and not exists(select 1 from expected_columns e left join pg_attribute a on a.attrelid=to_regclass('public.testimonials') and a.attname=e.name and not a.attisdropped
      where a.attnum is null or format_type(a.atttypid,a.atttypmod)<>e.typ or not a.attnotnull)
  union all select 'legacy_testimonial_triggers_match',count(*)=2 and coalesce(bool_and(t.oid is not null and t.tgenabled='O' and not t.tgisinternal
      and t.tgtype=e.tgtype and t.tgnargs=e.tgnargs and t.tgfoid=to_regprocedure('public.'||e.function_signature)
      and md5(pg_get_triggerdef(t.oid,true))=e.definition_md5),false)
    from legacy_triggers e left join pg_trigger t on t.tgrelid=to_regclass('public.testimonials') and t.tgname=e.name
  union all select 'legacy_function_bodies_known_and_bounded',count(*)=2 and coalesce(bool_and(oid is not null and prokind='f'
      and owner='postgres' and prosecdef and prorettype='trigger'::regtype and proconfig=expected_configuration
      and md5(definition)=expected_md5 and octet_length(definition)<=32768),false) from fmeta
  union all select 'tenant_roles_restricted_no_schema_create',count(*)=2 and coalesce(bool_and(not rolsuper and not rolbypassrls and not rolinherit
      and not rolcreatedb and not rolcreaterole and not rolreplication and (rolname<>'app_tenant_rpc_owner' or not rolcanlogin)
      and not has_schema_privilege(rolname,'public','CREATE')),false) from pg_roles where rolname in ('app_tenant_runtime','app_tenant_rpc_owner')
  union all select 'runtime_source_authority_available',has_table_privilege('app_tenant_runtime','public.testimonials','SELECT')
      and has_table_privilege('app_tenant_runtime','public.testimonials','INSERT')
      and has_table_privilege('app_tenant_runtime','public.hotels','SELECT')
      and has_table_privilege('app_tenant_runtime','public.notification_events','SELECT')
      and pg_get_serial_sequence('public.testimonials','id') is not null
      and coalesce(has_sequence_privilege('app_tenant_runtime',pg_get_serial_sequence('public.testimonials','id'),'USAGE'),false)
  union all select 'known_canonical_unique_indexes_valid',count(*)=2 and coalesce(bool_and(i.indexrelid is not null and i.indisunique and i.indisvalid and i.indisready
      and md5(pg_get_indexdef(i.indexrelid))=e.definition_md5
      and md5(coalesce(pg_get_expr(i.indpred,i.indrelid),''))=e.predicate_md5),false)
    from (values('public.hotels_tenant_id_id_uidx','1c9c4c1b7a4f6110b1c27ef6e35aee4b','d41d8cd98f00b204e9800998ecf8427e'),
      ('public.idx_notification_events_hotel_dedupe','241b8639c7480f7c54b711fc02688fcb','a21cfb1b90ac32805bb017ecc4ed502e')) e(name,definition_md5,predicate_md5)
    left join pg_index i on i.indexrelid=to_regclass(e.name)
  union all select 'source_constraints_validated',count(*)>0 and coalesce(bool_and(c.convalidated),false)
    from names n join pg_constraint c on c.conrelid=to_regclass('public.'||n.name)
  union all select 'testimonial_owner_fk_and_primary_validated',
    exists(select 1 from pg_constraint c where c.conrelid=to_regclass('public.testimonials') and c.contype='p' and c.convalidated
      and md5(pg_get_constraintdef(c.oid,true))='4c6419b3704337bbfe50f018842a9ad3')
    and exists(select 1 from pg_constraint c where c.conrelid=to_regclass('public.testimonials') and c.contype='f' and c.convalidated
      and c.confrelid=to_regclass('public.hotels') and md5(pg_get_constraintdef(c.oid,true))='dc17babc02f046e599ef58d04356de3c')
  union all select 'prior_shared_and_support_controls_disabled',count(*)=2 and count(distinct name)=2 and coalesce(bool_and(not enabled and schema_version=1),false) from controls
  union all select 'testimonial_outbox_present_disabled',
    (select count(*)=1 and bool_and(not enabled and min_event_id is null and testimonial_floor is null and activated_at is null and schema_version=1) from public.task7d_testimonial_notification_control)
    and (select count(*)=0 from public.task7d_testimonial_notification_intents)
    and exists(select 1 from pg_trigger where tgrelid=to_regclass('public.testimonials') and tgname='zz_task7d_testimonial_intent_capture' and tgenabled='O' and not tgisinternal and tgtype=5 and tgnargs=0 and tgfoid=to_regprocedure('public.task7d_record_testimonial_notification_intent()'))
),
rows(section,object_identity,details) as (
  select 'context'::text,'execution'::text,jsonb_build_object('script','TASK7D_TESTIMONIAL_SOURCE_AFTER_INVENTORY_V1',
    'scope','METADATA_AND_AGGREGATES_ONLY','captured_at',clock_timestamp(),'transaction_read_only',current_setting('transaction_read_only'),'server_version',current_setting('server_version'))
  union all select 'check',name,jsonb_build_object('passed',passed) from checks
  union all select 'relation','public.'||n.name,jsonb_build_object('present',c.oid is not null,'owner',pg_get_userbyid(c.relowner),
    'rls_enabled',c.relrowsecurity,'force_rls',c.relforcerowsecurity,'policy_count',(select count(*) from pg_policy p where p.polrelid=c.oid),
    'columns',(select jsonb_agg(jsonb_build_object('name',a.attname,'type',format_type(a.atttypid,a.atttypmod),'not_null',a.attnotnull,
      'default_present',a.atthasdef,'default_expression_md5',case when d.oid is not null then md5(pg_get_expr(d.adbin,d.adrelid)) end) order by a.attnum)
      from pg_attribute a left join pg_attrdef d on d.adrelid=a.attrelid and d.adnum=a.attnum where a.attrelid=c.oid and a.attnum>0 and not a.attisdropped))
    from names n left join pg_class c on c.oid=to_regclass('public.'||n.name)
  union all select 'policy','public.'||n.name||':'||p.polname,jsonb_build_object('command',p.polcmd,'roles',(select jsonb_agg(r.rolname order by r.rolname) from pg_roles r where r.oid=any(p.polroles)),
    'permissive',p.polpermissive,'using_md5',md5(coalesce(pg_get_expr(p.polqual,p.polrelid),'')),'check_md5',md5(coalesce(pg_get_expr(p.polwithcheck,p.polrelid),'')))
    from names n join pg_policy p on p.polrelid=to_regclass('public.'||n.name)
  union all select 'table_grant','public.'||n.name||':'||r.name,jsonb_build_object('select',has_table_privilege(r.name,'public.'||n.name,'SELECT'),
    'insert',has_table_privilege(r.name,'public.'||n.name,'INSERT'),'update',has_table_privilege(r.name,'public.'||n.name,'UPDATE'),'delete',has_table_privilege(r.name,'public.'||n.name,'DELETE')) from names n cross join roles r
  union all select 'role',r.rolname,jsonb_build_object('login',r.rolcanlogin,'superuser',r.rolsuper,'bypass_rls',r.rolbypassrls,'inherit',r.rolinherit,
    'create_db',r.rolcreatedb,'create_role',r.rolcreaterole,'replication',r.rolreplication,'public_schema_create',has_schema_privilege(r.rolname,'public','CREATE'))
    from pg_roles r where r.rolname in ('app_tenant_runtime','app_tenant_rpc_owner')
  union all select 'sequence','public.testimonials.id',jsonb_build_object('present',pg_get_serial_sequence('public.testimonials','id') is not null,
    'runtime_usage',coalesce(has_sequence_privilege('app_tenant_runtime',pg_get_serial_sequence('public.testimonials','id'),'USAGE'),false))
  union all select 'trigger','public.'||n.name||':'||t.tgname,jsonb_build_object('enabled',t.tgenabled,'type_bits',t.tgtype,'argument_count',t.tgnargs,
    'definition_md5',md5(pg_get_triggerdef(t.oid,true)),'function_identity',t.tgfoid::regprocedure::text,
    'function_definition_md5',case when p.prokind='f' then md5(pg_get_functiondef(p.oid)) end)
    from names n join pg_trigger t on t.tgrelid=to_regclass('public.'||n.name) join pg_proc p on p.oid=t.tgfoid where not t.tgisinternal
  union all select 'routine','public.'||signature,jsonb_build_object('present',oid is not null,'owner',owner,'security_definer',prosecdef,
    'configuration',proconfig,'definition_md5',md5(definition),'definition_bytes',octet_length(definition),
    'definition',case when md5(definition)=expected_md5 and octet_length(definition)<=32768 then definition end) from fmeta
  union all select 'constraint','public.'||n.name||':'||c.conname,jsonb_build_object('type',c.contype,'validated',c.convalidated,
    'deferrable',c.condeferrable,'initially_deferred',c.condeferred,'definition_md5',md5(pg_get_constraintdef(c.oid,true)),
    'columns',(select jsonb_agg(a.attname order by k.ord) from unnest(c.conkey) with ordinality k(attnum,ord) join pg_attribute a on a.attrelid=c.conrelid and a.attnum=k.attnum),
    'referenced_relation',case when c.confrelid<>0 then c.confrelid::regclass::text end)
    from names n join pg_constraint c on c.conrelid=to_regclass('public.'||n.name)
  union all select 'index','public.'||ci.relname,jsonb_build_object('table',n.name,'unique',i.indisunique,'primary',i.indisprimary,'ready',i.indisready,
    'valid',i.indisvalid,'definition_md5',md5(pg_get_indexdef(i.indexrelid)),'predicate_md5',case when i.indpred is not null then md5(pg_get_expr(i.indpred,i.indrelid)) end)
    from names n join pg_index i on i.indrelid=to_regclass('public.'||n.name) join pg_class ci on ci.oid=i.indexrelid
  union all select 'control',name,jsonb_build_object('enabled',enabled,'min_event_id',min_event_id::text,'activated_at',activated_at,'schema_version',schema_version,'source_floor',source_floor::text) from controls
  union all select 'queue_metric','testimonials_total',jsonb_build_object('count',count(*)) from public.testimonials
  union all select 'queue_metric','testimonial_notifications_total',jsonb_build_object('count',count(*)) from public.notification_events where source_type='testimonial'
  union all select 'queue_metric','support_intents_total',jsonb_build_object('count',count(*)) from public.task7d_support_notification_intents
)
select section,object_identity,details from rows order by section,object_identity;
commit;
