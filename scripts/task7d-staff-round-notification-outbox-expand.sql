-- Additive staff-round intent candidate; MANUAL TEST expansion, disabled.
-- Existing staff RPC and financial routines/triggers are not replaced. Full
-- Source10/after-inventory preservation is required before target acceptance.
begin;
set local lock_timeout='2s';
set local statement_timeout='15s';
do $preflight$
begin
 if current_user<>'postgres' or not exists(select 1 from pg_roles where rolname=current_user and (rolsuper or rolbypassrls)) then raise exception 'TASK7D_OPERATOR_REQUIRED'; end if;
 if to_regclass('public.task7d_staff_round_notification_control') is not null or to_regclass('public.task7d_staff_round_notification_intents') is not null then raise exception 'TASK7D_STAFF_ROUND_OUTBOX_ALREADY_PRESENT_REVIEW_VERIFY'; end if;
 if exists(select 1 from pg_proc where pronamespace='public'::regnamespace and proname in ('task7d_add_staff_round_with_intent','task7d_record_staff_round_notification_intent','task7d_staff_round_notification_producer_preflight','task7d_configure_staff_round_notification_intents','task7d_staff_round_notification_readiness','task7d_list_staff_round_notification_intents','task7d_ack_staff_round_notification_intent')) then raise exception 'TASK7D_STAFF_ROUND_ROUTINE_ALREADY_PRESENT'; end if;
 if (select count(*) from pg_roles where rolname in ('app_tenant_runtime','app_tenant_rpc_owner') and not rolsuper and not rolbypassrls and not rolinherit and not rolcreatedb and not rolcreaterole and not rolreplication and (rolname<>'app_tenant_rpc_owner' or not rolcanlogin) and not has_schema_privilege(rolname,'public','CREATE'))<>2 then raise exception 'TASK7D_STAFF_ROUND_RUNTIME_ROLES_UNSAFE'; end if;
 if to_regclass('public.task7d_notification_worker_control') is null or to_regclass('public.task7d_support_notification_control') is null or to_regclass('public.task7d_testimonial_notification_control') is null then raise exception 'TASK7D_STAFF_ROUND_PRIOR_SCHEMAS_REQUIRED'; end if;
 if (select count(*)<>1 or not coalesce(bool_and(not enabled and min_event_id is null and activated_at is null),false) from public.task7d_notification_worker_control)
  or (select count(*)<>1 or not coalesce(bool_and(not enabled and min_event_id is null and support_request_floor is null and activated_at is null),false) from public.task7d_support_notification_control)
  or (select count(*)<>1 or not coalesce(bool_and(not enabled and min_event_id is null and testimonial_floor is null and activated_at is null),false) from public.task7d_testimonial_notification_control) then raise exception 'TASK7D_STAFF_ROUND_PRIOR_CONTROLS_NOT_PRISTINE'; end if;
 if exists(select 1 from (values('order_rounds'),('orders'),('hotels'),('notification_events')) e(name) left join pg_class c on c.oid=to_regclass('public.'||e.name) where c.oid is null or pg_get_userbyid(c.relowner)<>'postgres' or not c.relrowsecurity or not c.relforcerowsecurity or not has_table_privilege('app_tenant_runtime',c.oid,'SELECT'))
  or not has_table_privilege('app_tenant_runtime','public.order_rounds','INSERT,UPDATE') or not has_table_privilege('app_tenant_runtime','public.orders','UPDATE') or not has_table_privilege('app_tenant_runtime','public.notification_events','INSERT') then raise exception 'TASK7D_STAFF_ROUND_SOURCE_AUTHORITY_REQUIRED'; end if;
 if (select count(*) from pg_attribute where attrelid='public.order_rounds'::regclass and attnum>0 and not attisdropped)<>22 or exists(select 1 from (values('id','bigint'),('hotel_slug','text'),('order_id','text'),('sequence_number','integer'),('kot_reference','text'),('source','text'),('status','text'),('items','jsonb'),('totals_delta','jsonb'),('note','text'),('idempotency_key','text'),('request_fingerprint','text'),('created_by_staff_id','bigint'),('created_by_role','text'),('created_at','timestamp with time zone'),('sent_to_kitchen_at','timestamp with time zone'),('updated_at','timestamp with time zone'),('row_version','bigint'),('cancelled_at','timestamp with time zone'),('cancellation_reason','text'),('tenant_id','uuid'),('property_id','bigint')) e(name,typ) left join pg_attribute a on a.attrelid='public.order_rounds'::regclass and a.attname=e.name and not a.attisdropped where a.attnum is null or format_type(a.atttypid,a.atttypmod)<>e.typ) then raise exception 'TASK7D_STAFF_ROUND_COLUMN_CONTRACT_CHANGED'; end if;
 if pg_get_serial_sequence('public.order_rounds','id') is null or not coalesce(has_sequence_privilege('app_tenant_runtime',pg_get_serial_sequence('public.order_rounds','id'),'USAGE'),false) then raise exception 'TASK7D_STAFF_ROUND_SEQUENCE_REQUIRED'; end if;
 if not exists(select 1 from pg_proc p where p.oid=to_regprocedure('public.add_staff_items_to_active_order(text,text,text,bigint,text,text,jsonb,jsonb,jsonb,text,bigint,text)') and pg_get_userbyid(p.proowner)='postgres' and not p.prosecdef and p.proconfig=array['search_path=public, pg_temp'] and md5(pg_get_functiondef(p.oid))='e774bb10381063a479e8946663004683') then raise exception 'TASK7D_STAFF_ROUND_LEGACY_RPC_CHANGED'; end if;
 if exists(select 1 from (values('anon',false),('authenticated',false),('service_role',true),('app_tenant_runtime',true),('app_tenant_rpc_owner',true)) r(name,allowed) where has_function_privilege(r.name,'public.add_staff_items_to_active_order(text,text,text,bigint,text,text,jsonb,jsonb,jsonb,text,bigint,text)','EXECUTE') is distinct from r.allowed) then raise exception 'TASK7D_STAFF_ROUND_LEGACY_RPC_AUTHORITY_CHANGED'; end if;
 if not exists(select 1 from pg_proc p where p.oid=to_regprocedure('public.task3c_apply_canonical_owner()') and pg_get_userbyid(p.proowner)='postgres' and p.prosecdef and p.proconfig=array['search_path=pg_catalog, public'] and md5(pg_get_functiondef(p.oid))='f3bf8d131fc8632b18025478a551816e') then raise exception 'TASK7D_STAFF_ROUND_CANONICAL_OWNER_CHANGED'; end if;
 if (select count(*) from pg_trigger where tgrelid='public.order_rounds'::regclass and not tgisinternal)<>1 or not exists(select 1 from pg_trigger t where t.tgrelid='public.order_rounds'::regclass and t.tgname='task3c_owner_trg_384a3139431e' and not t.tgisinternal and t.tgenabled='O' and t.tgtype=23 and t.tgnargs=1 and t.tgfoid=to_regprocedure('public.task3c_apply_canonical_owner()') and md5(pg_get_triggerdef(t.oid,true))='8fa4fa06120699f75c7e88b9d01a3647') then raise exception 'TASK7D_STAFF_ROUND_OWNER_TRIGGER_CHANGED'; end if;
end $preflight$;
create table public.task7d_staff_round_notification_control(
  singleton boolean primary key default true check(singleton),enabled boolean not null default false,
  min_event_id bigint check(min_event_id>0),staff_round_floor bigint check(staff_round_floor>0),activated_at timestamptz,
  schema_version integer not null default 1 check(schema_version=1),
  check(not enabled or (min_event_id is not null and staff_round_floor is not null and activated_at is not null))
);
insert into public.task7d_staff_round_notification_control(singleton) values(true);
create table public.task7d_staff_round_notification_intents(
  event_id bigint primary key references public.notification_events(id),tenant_id uuid not null,property_id bigint not null,
  hotel_slug text not null,source_type text not null check(source_type='order'),source_id text not null,round_id bigint not null unique references public.order_rounds(id),round_sequence integer not null check(round_sequence>=2),
  event_type text not null check(event_type='order_created'),created_at timestamptz not null default now(),completed_at timestamptz,
  unique(tenant_id,property_id,source_id,round_sequence),foreign key(tenant_id,property_id) references public.hotels(tenant_id,id)
);
create index task7d_staff_round_notification_pending_idx on public.task7d_staff_round_notification_intents(created_at,event_id) where completed_at is null;
alter table public.task7d_staff_round_notification_control enable row level security;
alter table public.task7d_staff_round_notification_control force row level security;
alter table public.task7d_staff_round_notification_intents enable row level security;
alter table public.task7d_staff_round_notification_intents force row level security;
revoke all on public.task7d_staff_round_notification_control,public.task7d_staff_round_notification_intents from public,anon,authenticated,service_role,app_tenant_runtime,app_tenant_rpc_owner;

create function public.task7d_configure_staff_round_notification_intents(p_enabled boolean)
returns jsonb language plpgsql set search_path=pg_catalog,public as $fn$
declare c public.task7d_staff_round_notification_control%rowtype;
begin
  if current_user<>'postgres' then raise exception 'TASK7D_OPERATOR_REQUIRED'; end if;
  if p_enabled is null then raise exception 'TASK7D_STAFF_ROUND_CONFIG_INVALID'; end if;
  select * into strict c from public.task7d_staff_round_notification_control where singleton for update;
  if p_enabled then
    perform 1 from public.task7d_notification_worker_control where singleton and enabled and min_event_id is not null for share;
    if not found then raise exception 'TASK7D_SHARED_GATE_MUST_ACTIVATE_FIRST'; end if;
  end if;
  if exists(select 1 from public.task7d_staff_round_notification_intents i join public.task7d_notification_delivery_state d on d.event_id=i.event_id where d.status='PROCESSING' and d.lease_until>clock_timestamp()) then raise exception 'TASK7D_ACTIVE_SENDERS_MUST_DRAIN'; end if;
  if p_enabled and c.min_event_id is null then
    lock table public.order_rounds,public.notification_events in share row exclusive mode;
    select coalesce(max(id),0)+1 into c.min_event_id from public.notification_events;
    select coalesce(max(id),0)+1 into c.staff_round_floor from public.order_rounds;
  end if;
  update public.task7d_staff_round_notification_control set enabled=p_enabled,min_event_id=c.min_event_id,staff_round_floor=c.staff_round_floor,activated_at=case when p_enabled then coalesce(activated_at,clock_timestamp()) else activated_at end where singleton;
  return jsonb_build_object('enabled',p_enabled,'schema_version',1,'min_event_id',c.min_event_id::text,'staff_round_floor',c.staff_round_floor::text);
end $fn$;

create function public.task7d_staff_round_notification_producer_preflight()
returns void language plpgsql security definer set search_path=pg_catalog,public as $fn$
begin
  if not (current_setting('role',true)='app_tenant_runtime' or (coalesce(current_setting('role',true),'none')='none' and session_user='app_tenant_runtime')) then raise exception 'TASK7D_STAFF_ROUND_RUNTIME_REQUIRED'; end if;
  if nullif(current_setting('app.tenant_id',true),'') is null or nullif(current_setting('app.property_id',true),'') is null then raise exception 'TASK7D_STAFF_ROUND_CONTEXT_REQUIRED'; end if;
  perform 1 from public.task7d_staff_round_notification_control where singleton and enabled for share;
  if not found then raise exception 'TASK7D_STAFF_ROUND_INTENT_DISABLED'; end if;
end $fn$;


-- Private deterministic card/intent bridge. The caller's original source write
-- and subsequent notification SELECT remain under caller FORCE RLS. Like the
-- existing service-role callback, card creation here is privileged and scoped;
-- it does not execute the caller's custom notification INSERT policy.
create function public.task7d_record_staff_round_notification_intent()
returns trigger language plpgsql security definer set search_path=pg_catalog,public as $fn$
declare c public.task7d_staff_round_notification_control%rowtype;t uuid;p bigint;o public.orders%rowtype;n public.notification_events%rowtype;
 presentation jsonb;request_value jsonb;visible_items jsonb;payload_value jsonb;dedupe_value text;drop_path text[];
begin
 if tg_table_schema<>'public' or tg_table_name<>'order_rounds' or tg_op<>'INSERT' or tg_when<>'AFTER' or tg_level<>'ROW' or tg_nargs<>0 then raise exception 'TASK7D_STAFF_ROUND_TRIGGER_BINDING_INVALID'; end if;
 if current_setting('app.task7d_staff_round_source_type',true) is distinct from 'staff_round' then return new; end if;
 if not(current_setting('role',true)='app_tenant_runtime' or(coalesce(current_setting('role',true),'none')='none' and session_user='app_tenant_runtime')) then raise exception 'TASK7D_STAFF_ROUND_RUNTIME_REQUIRED'; end if;
 begin t:=nullif(current_setting('app.tenant_id',true),'')::uuid;p:=nullif(current_setting('app.property_id',true),'')::bigint;
  presentation:=nullif(current_setting('app.task7d_staff_round_presentation',true),'')::jsonb;
  request_value:=nullif(current_setting('app.task7d_staff_round_request',true),'')::jsonb;
 exception when invalid_text_representation or numeric_value_out_of_range then raise exception 'TASK7D_STAFF_ROUND_CONTEXT_REQUIRED'; end;
 if t is null or p is null or p<1 or new.id is null or new.id<1 or new.tenant_id is distinct from t or new.property_id is distinct from p then raise exception 'TASK7D_STAFF_ROUND_CONTEXT_OR_SOURCE_INVALID'; end if;
 select * into c from public.task7d_staff_round_notification_control where singleton and enabled for share;if not found then raise exception 'TASK7D_STAFF_ROUND_INTENT_DISABLED'; end if;
 if new.id<c.staff_round_floor then raise exception 'TASK7D_STAFF_ROUND_FRESH_SOURCE_REQUIRED'; end if;
 if jsonb_typeof(presentation) is distinct from 'object' or jsonb_typeof(presentation->'actor') is distinct from 'object' or jsonb_typeof(presentation->'includeFinancials') is distinct from 'boolean' or jsonb_typeof(request_value) is distinct from 'object' then raise exception 'TASK7D_STAFF_ROUND_PRESENTATION_REQUIRED'; end if;
 if new.source is distinct from 'staff' or new.status is distinct from 'new' or new.sequence_number<2 or jsonb_typeof(new.items) is distinct from 'array' or new.order_id is distinct from request_value->>'p_order_id' or new.idempotency_key is distinct from request_value->>'p_idempotency_key' or new.request_fingerprint is distinct from request_value->>'p_request_fingerprint' or new.created_by_role is distinct from nullif(btrim(request_value->>'p_created_by_role'),'') then raise exception 'TASK7D_STAFF_ROUND_MARKED_SOURCE_CONFLICT'; end if;
 if new.created_by_staff_id is distinct from nullif(request_value->>'p_created_by_staff_id','')::bigint then raise exception 'TASK7D_STAFF_ROUND_ACTOR_CONFLICT'; end if;
 select * into o from public.orders where id::text=new.order_id and tenant_id=t and property_id=p and hotel_slug=new.hotel_slug;
 if not found or not exists(select 1 from public.hotels where id=p and tenant_id=t and slug=new.hotel_slug) then raise exception 'TASK7D_STAFF_ROUND_CANONICAL_SOURCE_REQUIRED'; end if;
 visible_items:=new.items;
 if presentation->'includeFinancials'='false'::jsonb then
  -- Match mapStaffOrderRound: camelCase boundary normalization, then recursive
  -- financial token keys only. Keep array positions, primitives and all others.
  for drop_path in
   with recursive nodes(path,value) as (
    select '{}'::text[],new.items
    union all
    select a.path||child.key,child.value from nodes a cross join lateral (
     select e.key,e.value from jsonb_each(case when jsonb_typeof(a.value)='object' then a.value else '{}'::jsonb end)e
     union all
     select (e.ordinality-1)::text,e.value from jsonb_array_elements(case when jsonb_typeof(a.value)='array' then a.value else '[]'::jsonb end)with ordinality e(value,ordinality)
    )child
   )
   select a.path||e.key from nodes a cross join lateral jsonb_each(case when jsonb_typeof(a.value)='object' then a.value else '{}'::jsonb end)e
    where e.key='__proto__' or translate(btrim(regexp_replace(e.key collate "C",'([a-z0-9])([A-Z])','\1_\2','g'),chr(9)||chr(10)||chr(11)||chr(12)||chr(13)||chr(32)||chr(160)||chr(5760)||chr(8192)||chr(8193)||chr(8194)||chr(8195)||chr(8196)||chr(8197)||chr(8198)||chr(8199)||chr(8200)||chr(8201)||chr(8202)||chr(8232)||chr(8233)||chr(8239)||chr(8287)||chr(12288)||chr(65279)),'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz')~'(^|_)(price|amount|total|subtotal|tax|gst|discount|savings|cost)(_|$)'
    order by cardinality(a.path) desc,a.path,e.key
  loop visible_items:=visible_items #- drop_path;end loop;
 end if;
 payload_value:=jsonb_build_object('eventType','order_items_added','orderId',request_value->>'p_order_id','tableNumber',request_value->>'p_table_number',
  'roundSequence',new.sequence_number,'kotReference',coalesce(new.kot_reference,''),'items',visible_items,'note',coalesce(new.note,''),'createdByStaff',presentation->'actor');
 dedupe_value:='order:'||new.order_id||':order_items_added:'||new.sequence_number::text;
 insert into public.notification_events(tenant_id,property_id,hotel_slug,source_type,source_id,event_type,dedupe_key,delivery_channel,status,payload,error_message,processed_at,updated_at)
  values(t,p,new.hotel_slug,'order',new.order_id,'order_created',dedupe_value,'internal','pending',payload_value,null,null,clock_timestamp())
  on conflict(hotel_slug,dedupe_key)where dedupe_key is not null do nothing returning * into n;
 if not found then select * into n from public.notification_events where hotel_slug=new.hotel_slug and dedupe_key=dedupe_value for share;end if;
 if n.id is null or n.id<c.min_event_id or n.tenant_id is distinct from t or n.property_id is distinct from p or n.hotel_slug is distinct from new.hotel_slug or n.source_type is distinct from 'order' or n.source_id is distinct from new.order_id or n.event_type is distinct from 'order_created' or n.payload is distinct from payload_value or n.status is distinct from 'pending' or n.delivery_channel is distinct from 'internal' or n.retry_count is distinct from 0 or n.processed_at is not null then raise exception 'TASK7D_STAFF_ROUND_NOTIFICATION_BINDING_CONFLICT';end if;
 insert into public.task7d_staff_round_notification_intents(event_id,tenant_id,property_id,hotel_slug,source_type,source_id,round_id,round_sequence,event_type)
  values(n.id,t,p,new.hotel_slug,'order',new.order_id,new.id,new.sequence_number,'order_created')on conflict(event_id)do nothing;
 if not exists(select 1 from public.task7d_staff_round_notification_intents i where i.event_id=n.id and i.tenant_id=t and i.property_id=p and i.hotel_slug=new.hotel_slug and i.source_type='order' and i.source_id=new.order_id and i.round_id=new.id and i.round_sequence=new.sequence_number and i.event_type='order_created')then raise exception 'TASK7D_STAFF_ROUND_INTENT_BINDING_CONFLICT';end if;
 perform set_config('app.task7d_staff_round_notification_result',jsonb_build_object('round_id',new.id::text,'event_id',n.id::text)::text,true);return new;
end $fn$;
create trigger task7d_staff_round_intent_capture after insert on public.order_rounds for each row execute function public.task7d_record_staff_round_notification_intent();

create function public.task7d_add_staff_round_with_intent(p_request jsonb,p_presentation jsonb)
returns jsonb language plpgsql security invoker set search_path=pg_catalog,public as $fn$
declare t uuid;p bigint;result jsonb;receipt jsonb;n jsonb;round_id_value bigint;order_id_value bigint;staff_id bigint;actor_numeric text;
 old_mode text:=current_setting('app.task7d_staff_round_source_type',true);old_presentation text:=current_setting('app.task7d_staff_round_presentation',true);
 old_request text:=current_setting('app.task7d_staff_round_request',true);old_result text:=current_setting('app.task7d_staff_round_notification_result',true);
begin
 if current_user<>'app_tenant_runtime' then raise exception 'TASK7D_STAFF_ROUND_RUNTIME_REQUIRED';end if;
 begin t:=nullif(current_setting('app.tenant_id',true),'')::uuid;p:=nullif(current_setting('app.property_id',true),'')::bigint;
 exception when invalid_text_representation or numeric_value_out_of_range then raise exception 'TASK7D_STAFF_ROUND_CONTEXT_REQUIRED';end;
 if t is null or p is null or p<1 or jsonb_typeof(p_request)is distinct from 'object' or jsonb_typeof(p_presentation)is distinct from 'object' then raise exception 'TASK7D_STAFF_ROUND_CONTEXT_OR_INPUT_INVALID';end if;
 if (select array_agg(key order by key)from jsonb_object_keys(p_request)key)is distinct from array['p_created_by_role','p_created_by_staff_id','p_expected_version','p_hotel_slug','p_idempotency_key','p_items','p_note','p_order_id','p_request_fingerprint','p_table_number','p_totals','p_totals_delta']::text[] then raise exception 'TASK7D_STAFF_ROUND_REQUEST_KEYS_INVALID';end if;
 if exists(select 1 from(values('p_hotel_slug'),('p_order_id'),('p_table_number'),('p_idempotency_key'),('p_request_fingerprint'),('p_note'),('p_created_by_role'))v(key)where jsonb_typeof(p_request->v.key)is distinct from 'string')
  or jsonb_typeof(p_request->'p_items')is distinct from 'array' or jsonb_typeof(p_request->'p_totals')is distinct from 'object' or jsonb_typeof(p_request->'p_totals_delta')is distinct from 'object'
  or coalesce(p_request->>'p_expected_version','')!~'^[0-9]+$' or (p_request->'p_created_by_staff_id'<>'null'::jsonb and coalesce(p_request->>'p_created_by_staff_id','')!~'^[1-9][0-9]*$') then raise exception 'TASK7D_STAFF_ROUND_REQUEST_TYPES_INVALID';end if;
 if not exists(select 1 from public.hotels where id=p and tenant_id=t and lower(btrim(slug))=lower(btrim(p_request->>'p_hotel_slug')))then raise exception 'TASK7D_STAFF_ROUND_CANONICAL_SOURCE_REQUIRED';end if;
 if (select array_agg(key order by key)from jsonb_object_keys(p_presentation)key)is distinct from array['actor','includeFinancials']::text[] or jsonb_typeof(p_presentation->'includeFinancials')is distinct from 'boolean' or jsonb_typeof(p_presentation->'actor')is distinct from 'object' then raise exception 'TASK7D_STAFF_ROUND_PRESENTATION_INVALID';end if;
 if (select array_agg(key order by key)from jsonb_object_keys(p_presentation->'actor')key)is distinct from array['displayName','id','role']::text[]
  or jsonb_typeof(p_presentation#>'{actor,displayName}')is distinct from 'string' or length(p_presentation#>>'{actor,displayName}')not between 1 and 256
  or jsonb_typeof(p_presentation#>'{actor,role}')is distinct from 'string' or length(p_presentation#>>'{actor,role}')not between 1 and 80
  or p_presentation#>>'{actor,role}' is distinct from p_request->>'p_created_by_role'
  or not((jsonb_typeof(p_presentation#>'{actor,id}')='string' and length(p_presentation#>>'{actor,id}')<=160)
    or(jsonb_typeof(p_presentation#>'{actor,id}')='number' and (p_presentation#>>'{actor,id}')~'^-?[0-9]+$' and abs((p_presentation#>>'{actor,id}')::numeric)<=9007199254740991))then raise exception 'TASK7D_STAFF_ROUND_PRESENTATION_INVALID';end if;
 staff_id:=nullif(p_request->>'p_created_by_staff_id','')::bigint;
 actor_numeric:=substring(ltrim(p_presentation#>>'{actor,id}',chr(9)||chr(10)||chr(11)||chr(12)||chr(13)||chr(32)||chr(160)||chr(5760)||chr(8192)||chr(8193)||chr(8194)||chr(8195)||chr(8196)||chr(8197)||chr(8198)||chr(8199)||chr(8200)||chr(8201)||chr(8202)||chr(8232)||chr(8233)||chr(8239)||chr(8287)||chr(12288)||chr(65279)) from '^[+]?([0-9]+)');
 if staff_id is not null and (actor_numeric is null or actor_numeric::numeric>9007199254740991 or actor_numeric::numeric<>staff_id::numeric)then raise exception 'TASK7D_STAFF_ROUND_ACTOR_MISMATCH';end if;
 perform public.task7d_staff_round_notification_producer_preflight();
 perform set_config('app.task7d_staff_round_source_type','staff_round',true);perform set_config('app.task7d_staff_round_presentation',p_presentation::text,true);
 perform set_config('app.task7d_staff_round_request',p_request::text,true);perform set_config('app.task7d_staff_round_notification_result','',true);
 begin
  result:=public.add_staff_items_to_active_order(p_request->>'p_hotel_slug',p_request->>'p_order_id',p_request->>'p_table_number',(p_request->>'p_expected_version')::bigint,p_request->>'p_idempotency_key',p_request->>'p_request_fingerprint',p_request->'p_items',p_request->'p_totals',p_request->'p_totals_delta',p_request->>'p_note',staff_id,p_request->>'p_created_by_role');
  if result->'ok'='true'::jsonb then
   round_id_value:=(result#>>'{round,id}')::bigint;order_id_value:=(result#>>'{order,id}')::bigint;
   -- Lossless bigint transport; retain ordinary numeric response IDs.
   result:=jsonb_set(jsonb_set(result,'{round,id}',case when round_id_value<=9007199254740991 then to_jsonb(round_id_value)else to_jsonb(round_id_value::text)end),'{order,id}',case when order_id_value<=9007199254740991 then to_jsonb(order_id_value)else to_jsonb(order_id_value::text)end);
   result:=jsonb_set(jsonb_set(result,'{round,property_id}',case when p<=9007199254740991 then to_jsonb(p)else to_jsonb(p::text)end),'{order,property_id}',case when p<=9007199254740991 then to_jsonb(p)else to_jsonb(p::text)end);
   if result->'duplicate'='false'::jsonb then
    receipt:=nullif(current_setting('app.task7d_staff_round_notification_result',true),'')::jsonb;
    if jsonb_typeof(receipt)is distinct from 'object' or receipt->>'round_id'is distinct from round_id_value::text or coalesce(receipt->>'event_id','')!~'^[1-9][0-9]*$' then raise exception 'TASK7D_STAFF_ROUND_INSERT_RECEIPT_REQUIRED';end if;
    select to_jsonb(e)||jsonb_build_object('id',e.id::text,'property_id',e.property_id::text)into n from public.notification_events e
     where e.id=(receipt->>'event_id')::bigint and e.tenant_id=t and e.property_id=p and e.source_type='order' and e.source_id=order_id_value::text and e.event_type='order_created';
    if n is null then raise exception 'TASK7D_STAFF_ROUND_NOTIFICATION_NOT_VISIBLE';end if;
   end if;
  end if;
 exception when others then
  perform set_config('app.task7d_staff_round_source_type',coalesce(old_mode,''),true);perform set_config('app.task7d_staff_round_presentation',coalesce(old_presentation,''),true);
  perform set_config('app.task7d_staff_round_request',coalesce(old_request,''),true);perform set_config('app.task7d_staff_round_notification_result',coalesce(old_result,''),true);raise;
 end;
 perform set_config('app.task7d_staff_round_source_type',coalesce(old_mode,''),true);perform set_config('app.task7d_staff_round_presentation',coalesce(old_presentation,''),true);
 perform set_config('app.task7d_staff_round_request',coalesce(old_request,''),true);perform set_config('app.task7d_staff_round_notification_result',coalesce(old_result,''),true);
 return result||jsonb_build_object('notification_intent_persisted',n is not null,'notification_event',n);
end $fn$;
create function public.task7d_staff_round_notification_readiness()
returns jsonb language sql security definer set search_path=pg_catalog,public as $fn$
  select jsonb_build_object('schema_version',schema_version,'enabled',enabled,'min_event_id',min_event_id::text,'staff_round_floor',staff_round_floor::text,
    'shared_enabled',(select enabled from public.task7d_notification_worker_control where singleton),
    'pending_intents',(select count(*) from public.task7d_staff_round_notification_intents where completed_at is null),
    'oldest_pending_seconds',(select coalesce(extract(epoch from clock_timestamp()-min(created_at)),0) from public.task7d_staff_round_notification_intents where completed_at is null),
    'active_leases',(select count(*) from public.task7d_staff_round_notification_intents i join public.task7d_notification_delivery_state d on d.event_id=i.event_id where i.completed_at is null and d.status='PROCESSING' and d.lease_until>clock_timestamp()),
    'dead_letters',(select count(*) from public.task7d_staff_round_notification_intents i join public.task7d_notification_delivery_state d on d.event_id=i.event_id where i.completed_at is null and d.status='DEAD_LETTER'))
  from public.task7d_staff_round_notification_control where singleton
$fn$;

create function public.task7d_list_staff_round_notification_intents(p_limit integer default 25)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $fn$
declare c public.task7d_staff_round_notification_control%rowtype;shared_floor bigint;result jsonb;
begin
  if p_limit is null or p_limit not between 1 and 25 then raise exception 'TASK7D_STAFF_ROUND_LIMIT_INVALID'; end if;
  select * into c from public.task7d_staff_round_notification_control where singleton and enabled for share;if not found then return '[]'::jsonb; end if;
  select min_event_id into shared_floor from public.task7d_notification_worker_control where singleton and enabled for share;if shared_floor is null then return '[]'::jsonb; end if;
  select coalesce(jsonb_agg(row_value order by created_at,event_id),'[]'::jsonb) into result from (
    select to_jsonb(n)||jsonb_build_object('id',n.id::text,'property_id',n.property_id::text) row_value,i.created_at,i.event_id
    from public.task7d_staff_round_notification_intents i join public.notification_events n on n.id=i.event_id
    join public.hotels h on h.id=i.property_id and h.tenant_id=i.tenant_id and h.slug=i.hotel_slug
    join public.order_rounds r on r.id=i.round_id and r.tenant_id=i.tenant_id and r.property_id=i.property_id and r.hotel_slug=i.hotel_slug and r.order_id=i.source_id and r.sequence_number=i.round_sequence
    join public.orders o on o.id::text=i.source_id and o.tenant_id=i.tenant_id and o.property_id=i.property_id and o.hotel_slug=i.hotel_slug
    left join public.task7d_notification_delivery_state d on d.event_id=i.event_id
    where i.completed_at is null and i.event_id>=c.min_event_id and i.event_id>=shared_floor and i.round_id>=c.staff_round_floor
      and n.tenant_id=i.tenant_id and n.property_id=i.property_id and n.hotel_slug=i.hotel_slug and n.source_type='order' and n.source_id=i.source_id and n.event_type='order_created' and n.payload->>'eventType'='order_items_added' and n.payload->>'orderId'=i.source_id and n.payload->'roundSequence'=to_jsonb(i.round_sequence) and n.dedupe_key='order:'||i.source_id||':order_items_added:'||i.round_sequence::text
      and ((n.status in ('pending','failed') and (d.event_id is null or (d.status in ('READY','PROCESSING') and (d.attempt_count<12 or (d.status='PROCESSING' and d.attempt_count=12)) and d.available_at<=clock_timestamp() and (d.lease_until is null or d.lease_until<=clock_timestamp())
        and d.tenant_id=i.tenant_id and d.property_id=i.property_id and d.hotel_slug=i.hotel_slug and d.source_type='order' and d.source_id=i.source_id and d.event_type='order_created')))
        or (n.status in ('sent','skipped') and d.status='SUCCEEDED' and d.tenant_id=i.tenant_id and d.property_id=i.property_id and d.hotel_slug=i.hotel_slug and d.source_type='order' and d.source_id=i.source_id and d.event_type='order_created' and d.claimed_retry_count=n.retry_count))
    order by i.created_at,i.event_id limit p_limit
  ) candidates;return result;
end $fn$;

create function public.task7d_ack_staff_round_notification_intent(p_event_id bigint)
returns boolean language plpgsql security definer set search_path=pg_catalog,public as $fn$
declare c public.task7d_staff_round_notification_control%rowtype;n public.notification_events%rowtype;d public.task7d_notification_delivery_state%rowtype;i public.task7d_staff_round_notification_intents%rowtype;
begin
  select * into c from public.task7d_staff_round_notification_control where singleton and enabled and p_event_id>=min_event_id for share;if not found then return false; end if;
  perform 1 from public.task7d_notification_worker_control where singleton and enabled and p_event_id>=min_event_id for share;if not found then return false; end if;
  select * into n from public.notification_events where id=p_event_id for update;if not found or coalesce(n.status,'') not in ('sent','skipped') then return false; end if;
  select * into d from public.task7d_notification_delivery_state where event_id=p_event_id and status='SUCCEEDED' for share;if not found then return false; end if;
  select * into i from public.task7d_staff_round_notification_intents where event_id=p_event_id for update;
  if not found or i.round_id<c.staff_round_floor or n.tenant_id is distinct from i.tenant_id or n.property_id is distinct from i.property_id or n.hotel_slug is distinct from i.hotel_slug or n.source_type is distinct from 'order' or n.source_id is distinct from i.source_id or n.event_type is distinct from 'order_created'
    or d.tenant_id is distinct from i.tenant_id or d.property_id is distinct from i.property_id or d.hotel_slug is distinct from i.hotel_slug or d.source_type is distinct from 'order' or d.source_id is distinct from i.source_id or d.event_type is distinct from 'order_created' or d.claimed_retry_count is distinct from n.retry_count
    or n.payload->>'eventType' is distinct from 'order_items_added' or n.payload->>'orderId' is distinct from i.source_id or n.payload->'roundSequence' is distinct from to_jsonb(i.round_sequence) or n.dedupe_key is distinct from 'order:'||i.source_id||':order_items_added:'||i.round_sequence::text
    or not exists(select 1 from public.order_rounds where id=i.round_id and tenant_id=i.tenant_id and property_id=i.property_id and hotel_slug=i.hotel_slug and order_id=i.source_id and sequence_number=i.round_sequence)
    or not exists(select 1 from public.orders where id::text=i.source_id and tenant_id=i.tenant_id and property_id=i.property_id and hotel_slug=i.hotel_slug)
    or not exists(select 1 from public.hotels where id=i.property_id and tenant_id=i.tenant_id and slug=i.hotel_slug) then return false; end if;
  update public.task7d_staff_round_notification_intents set completed_at=coalesce(completed_at,clock_timestamp()) where event_id=p_event_id;return true;
end $fn$;

revoke all on function public.task7d_configure_staff_round_notification_intents(boolean),public.task7d_record_staff_round_notification_intent(),public.task7d_staff_round_notification_producer_preflight(),public.task7d_add_staff_round_with_intent(jsonb,jsonb),public.task7d_staff_round_notification_readiness(),public.task7d_list_staff_round_notification_intents(integer),public.task7d_ack_staff_round_notification_intent(bigint)
  from public,anon,authenticated,service_role,app_tenant_runtime,app_tenant_rpc_owner;
grant execute on function public.task7d_add_staff_round_with_intent(jsonb,jsonb),public.task7d_staff_round_notification_producer_preflight() to app_tenant_runtime;
grant execute on function public.task7d_staff_round_notification_readiness(),public.task7d_list_staff_round_notification_intents(integer),public.task7d_ack_staff_round_notification_intent(bigint) to service_role;
commit;
