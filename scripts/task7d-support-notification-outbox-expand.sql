-- Additive support-request scope only. MANUAL TEST expansion; disabled on creation.
-- Does not replace the accepted public 04R package, alter business policies,
-- transfer ownership, backfill, claim, replay or activate a sender.
begin;
set local lock_timeout='2s';
set local statement_timeout='15s';

do $preflight$
begin
  if current_user<>'postgres' or not exists(select 1 from pg_roles where rolname=current_user and (rolsuper or rolbypassrls)) then raise exception 'TASK7D_OPERATOR_REQUIRED'; end if;
  if to_regclass('public.task7d_support_notification_control') is not null or to_regclass('public.task7d_support_notification_intents') is not null then raise exception 'TASK7D_SUPPORT_OUTBOX_ALREADY_PRESENT_REVIEW_VERIFY'; end if;
  if exists(select 1 from pg_proc where pronamespace='public'::regnamespace and proname in ('task7d_create_support_source_with_intent','task7d_record_support_notification_intent','task7d_support_notification_producer_preflight','task7d_configure_support_notification_intents','task7d_support_notification_readiness','task7d_list_support_notification_intents','task7d_ack_support_notification_intent')) then raise exception 'TASK7D_SUPPORT_OUTBOX_ROUTINE_ALREADY_PRESENT'; end if;
  if not exists(select 1 from pg_roles where rolname='app_tenant_rpc_owner' and not rolcanlogin and not rolsuper and not rolbypassrls and not rolinherit and not rolcreatedb and not rolcreaterole and not rolreplication)
    or has_schema_privilege('app_tenant_rpc_owner','public','CREATE') then raise exception 'TASK7D_RPC_OWNER_UNSAFE'; end if;
  if not exists(select 1 from pg_roles where rolname='app_tenant_runtime' and not rolsuper and not rolbypassrls and not rolcreatedb and not rolcreaterole and not rolreplication and not rolinherit)
    or has_schema_privilege('app_tenant_runtime','public','CREATE') then raise exception 'TASK7D_RUNTIME_ROLE_UNSAFE'; end if;
  if to_regclass('public.task7d_notification_delivery_state') is null or to_regclass('public.task7d_notification_worker_control') is null then raise exception 'TASK7D_SHARED_NOTIFICATION_SCHEMA_REQUIRED'; end if;
  -- A paused, previously activated control is a different cutover state. Stop
  -- before DDL rather than reset its floors or fail only in the verifier later.
  if (select count(*)<>1 or not coalesce(bool_and(not enabled and min_event_id is null and activated_at is null),false) from public.task7d_notification_worker_control)
    then raise exception 'TASK7D_SHARED_NOTIFICATION_CONTROL_NOT_PRISTINE'; end if;
  if exists(select 1 from (values('order_support_requests'),('orders'),('hotels'),('notification_events')) t(name)
    left join pg_class c on c.oid=to_regclass('public.'||t.name) where c.oid is null or pg_get_userbyid(c.relowner)<>'postgres' or not c.relrowsecurity or not c.relforcerowsecurity)
    or not has_table_privilege('app_tenant_runtime','public.order_support_requests','INSERT')
    or exists(select 1 from (values('order_support_requests'),('orders'),('hotels'),('notification_events')) t(name) where not has_table_privilege('app_tenant_runtime','public.'||name,'SELECT')) then raise exception 'TASK7D_SUPPORT_SOURCE_AUTHORITY_PRECONDITION_FAILED'; end if;
  if exists(
    with expected(tab,col,typ) as (
      select 'order_support_requests',c.col,c.typ from (values('id','bigint'),('tenant_id','uuid'),('property_id','bigint'),('hotel_slug','text'),('hotel_name','text'),('order_id','text'),('table_number','text'),('request_type','text'),('status','text'),('order_status','text'),('message','text'),('source','text'),('metadata','jsonb'),('created_at','timestamp with time zone'),('updated_at','timestamp with time zone')) c(col,typ)
      union all select 'orders',c.col,c.typ from (values('id','bigint'),('tenant_id','uuid'),('property_id','bigint'),('hotel_slug','text')) c(col,typ)
    ) select 1 from expected e left join pg_attribute a on a.attrelid=to_regclass('public.'||e.tab) and a.attname=e.col and not a.attisdropped where a.attnum is null or format_type(a.atttypid,a.atttypmod)<>e.typ or (e.tab='order_support_requests' and not a.attnotnull) or (e.tab='orders' and e.col<>'hotel_slug' and not a.attnotnull)
  ) then raise exception 'TASK7D_SUPPORT_SOURCE_COLUMN_CONTRACT_CHANGED'; end if;
  if pg_get_serial_sequence('public.order_support_requests','id') is null or not coalesce(has_sequence_privilege('app_tenant_runtime',pg_get_serial_sequence('public.order_support_requests','id'),'USAGE'),false) then raise exception 'TASK7D_SUPPORT_SOURCE_SEQUENCE_AUTHORITY_REQUIRED'; end if;
  if exists(select 1 from pg_trigger where tgrelid='public.order_support_requests'::regclass and tgname='task7d_support_intent_capture') then raise exception 'TASK7D_SUPPORT_TRIGGER_ALREADY_PRESENT'; end if;
end $preflight$;

create table public.task7d_support_notification_control (
  singleton boolean primary key default true check(singleton),enabled boolean not null default false,
  min_event_id bigint check(min_event_id>0),support_request_floor bigint check(support_request_floor>0),
  activated_at timestamptz,schema_version integer not null default 1 check(schema_version=1),
  check(not enabled or (min_event_id is not null and support_request_floor is not null and activated_at is not null))
);
insert into public.task7d_support_notification_control(singleton) values(true);
create table public.task7d_support_notification_intents (
  event_id bigint primary key references public.notification_events(id),tenant_id uuid not null,property_id bigint not null,
  hotel_slug text not null,source_type text not null check(source_type='support_request'),source_id bigint not null check(source_id>0),
  event_type text not null check(event_type='support_request_created'),order_id text not null,
  created_at timestamptz not null default now(),completed_at timestamptz,
  unique(tenant_id,property_id,source_type,source_id),foreign key(tenant_id,property_id) references public.hotels(tenant_id,id)
);
create index task7d_support_notification_pending_idx on public.task7d_support_notification_intents(created_at,event_id) where completed_at is null;
alter table public.task7d_support_notification_control enable row level security;
alter table public.task7d_support_notification_control force row level security;
alter table public.task7d_support_notification_intents enable row level security;
alter table public.task7d_support_notification_intents force row level security;
revoke all on public.task7d_support_notification_control,public.task7d_support_notification_intents from public,anon,authenticated,service_role,app_tenant_runtime,app_tenant_rpc_owner;

create function public.task7d_configure_support_notification_intents(p_enabled boolean)
returns jsonb language plpgsql set search_path=pg_catalog,public as $fn$
declare c public.task7d_support_notification_control%rowtype;
begin
  if current_user<>'postgres' then raise exception 'TASK7D_OPERATOR_REQUIRED'; end if;
  if p_enabled is null then raise exception 'TASK7D_SUPPORT_CONFIG_INVALID'; end if;
  select * into strict c from public.task7d_support_notification_control where singleton for update;
  if p_enabled then
    perform 1 from public.task7d_notification_worker_control where singleton and enabled and min_event_id is not null for share;
    if not found then raise exception 'TASK7D_SHARED_GATE_MUST_ACTIVATE_FIRST'; end if;
  end if;
  if exists(select 1 from public.task7d_support_notification_intents i join public.task7d_notification_delivery_state d on d.event_id=i.event_id where d.status='PROCESSING' and d.lease_until>clock_timestamp()) then raise exception 'TASK7D_ACTIVE_SENDERS_MUST_DRAIN'; end if;
  if p_enabled and c.min_event_id is null then
    lock table public.order_support_requests,public.notification_events in share row exclusive mode;
    select coalesce(max(id),0)+1 into c.min_event_id from public.notification_events;
    select coalesce(max(id),0)+1 into c.support_request_floor from public.order_support_requests;
  end if;
  update public.task7d_support_notification_control set enabled=p_enabled,min_event_id=c.min_event_id,support_request_floor=c.support_request_floor,
    activated_at=case when p_enabled then coalesce(activated_at,clock_timestamp()) else activated_at end where singleton;
  return jsonb_build_object('enabled',p_enabled,'schema_version',1,'min_event_id',c.min_event_id::text,'support_request_floor',c.support_request_floor::text);
end $fn$;

-- Locks control before INSERT. This helper grants no business read/write power.
create function public.task7d_support_notification_producer_preflight()
returns void language plpgsql security definer set search_path=pg_catalog,public as $fn$
begin
  if not (current_setting('role',true)='app_tenant_runtime' or (coalesce(current_setting('role',true),'none')='none' and session_user='app_tenant_runtime')) then raise exception 'TASK7D_SUPPORT_RUNTIME_REQUIRED'; end if;
  if nullif(current_setting('app.tenant_id',true),'') is null or nullif(current_setting('app.property_id',true),'') is null then raise exception 'TASK7D_SUPPORT_CONTEXT_REQUIRED'; end if;
  perform 1 from public.task7d_support_notification_control where singleton and enabled for share;
  if not found then raise exception 'TASK7D_SUPPORT_INTENT_DISABLED'; end if;
end $fn$;

create function public.task7d_record_support_notification_intent()
returns trigger language plpgsql security definer set search_path=pg_catalog,public as $fn$
declare c public.task7d_support_notification_control%rowtype;t uuid;p bigint;n public.notification_events%rowtype;payload_value jsonb;dedupe_value text;
begin
  if tg_table_schema<>'public' or tg_table_name<>'order_support_requests' or tg_op<>'INSERT' or tg_when<>'AFTER' or tg_level<>'ROW' or tg_nargs<>0 then raise exception 'TASK7D_SUPPORT_TRIGGER_BINDING_INVALID'; end if;
  if current_setting('app.task7d_support_source_type',true) is distinct from 'support_request' then return new; end if;
  if not (current_setting('role',true)='app_tenant_runtime' or (coalesce(current_setting('role',true),'none')='none' and session_user='app_tenant_runtime')) then raise exception 'TASK7D_SUPPORT_RUNTIME_REQUIRED'; end if;
  begin t:=nullif(current_setting('app.tenant_id',true),'')::uuid;p:=nullif(current_setting('app.property_id',true),'')::bigint;
  exception when invalid_text_representation or numeric_value_out_of_range then raise exception 'TASK7D_SUPPORT_CONTEXT_REQUIRED'; end;
  if t is null or p is null or p<1 or new.id is null or new.id<1 or new.tenant_id is distinct from t or new.property_id is distinct from p then raise exception 'TASK7D_SUPPORT_CONTEXT_OR_SOURCE_INVALID'; end if;
  select * into c from public.task7d_support_notification_control where singleton and enabled for share;
  if not found then raise exception 'TASK7D_SUPPORT_INTENT_DISABLED'; end if;
  if new.id<c.support_request_floor then raise exception 'TASK7D_SUPPORT_FRESH_SOURCE_REQUIRED'; end if;
  if new.status is distinct from 'new' or new.source is distinct from 'order_tracking' or coalesce(new.request_type,'') not in ('bill','help') or coalesce(new.order_id,'') !~ '^[1-9][0-9]*$' then raise exception 'TASK7D_SUPPORT_INPUT_INVALID'; end if;
  if not exists(select 1 from public.hotels h where h.id=p and h.tenant_id=t and h.slug=new.hotel_slug)
    or not exists(select 1 from public.orders o where o.id=new.order_id::bigint and o.tenant_id=t and o.property_id=p and o.hotel_slug=new.hotel_slug) then raise exception 'TASK7D_SUPPORT_CANONICAL_SOURCE_REQUIRED'; end if;
  payload_value:=jsonb_build_object('supportRequestId',case when new.id<=9007199254740991 then to_jsonb(new.id) else to_jsonb(new.id::text) end,
    'hotelName',coalesce(new.hotel_name,''),'hotelSlug',new.hotel_slug,'orderId',new.order_id,'tableNumber',coalesce(new.table_number,''),
    'requestType',new.request_type,'status',coalesce(nullif(new.status,''),'new'),'orderStatus',coalesce(nullif(new.order_status,''),'new'),
    'message',coalesce(new.message,''),'source',coalesce(nullif(new.source,''),'order_tracking'));
  dedupe_value:='support_request:'||new.id::text||':support_request_created:';
  insert into public.notification_events(tenant_id,property_id,hotel_slug,source_type,source_id,event_type,dedupe_key,delivery_channel,status,payload,error_message,processed_at,updated_at)
    values(t,p,new.hotel_slug,'support_request',new.id::text,'support_request_created',dedupe_value,'internal','pending',payload_value,null,null,clock_timestamp())
    on conflict(hotel_slug,dedupe_key) where dedupe_key is not null do nothing returning * into n;
  if not found then select * into n from public.notification_events where hotel_slug=new.hotel_slug and dedupe_key=dedupe_value for share; end if;
  if n.id is null or n.id<c.min_event_id or n.tenant_id is distinct from t or n.property_id is distinct from p or n.hotel_slug is distinct from new.hotel_slug or n.source_type is distinct from 'support_request' or n.source_id is distinct from new.id::text or n.event_type is distinct from 'support_request_created' or n.payload is distinct from payload_value then raise exception 'TASK7D_SUPPORT_NOTIFICATION_BINDING_CONFLICT'; end if;
  insert into public.task7d_support_notification_intents(event_id,tenant_id,property_id,hotel_slug,source_type,source_id,event_type,order_id)
    values(n.id,t,p,new.hotel_slug,'support_request',new.id,'support_request_created',new.order_id) on conflict(event_id) do nothing;
  if not exists(select 1 from public.task7d_support_notification_intents i where i.event_id=n.id and i.tenant_id=t and i.property_id=p and i.hotel_slug=n.hotel_slug and i.source_type='support_request' and i.source_id=new.id and i.event_type='support_request_created' and i.order_id=new.order_id) then raise exception 'TASK7D_SUPPORT_INTENT_BINDING_CONFLICT'; end if;
  perform set_config('app.task7d_support_notification_result',jsonb_build_object('source_id',new.id::text,'event_id',n.id::text)::text,true);
  return new;
end $fn$;
create trigger task7d_support_intent_capture after insert on public.order_support_requests for each row execute function public.task7d_record_support_notification_intent();

-- Business INSERT and result SELECT retain the caller's FORCE RLS authority.
create function public.task7d_create_support_source_with_intent(p_source jsonb)
returns jsonb language plpgsql security invoker set search_path=pg_catalog,public as $fn$
declare t uuid;p bigint;h text;s jsonb;source_id_value bigint;n jsonb;receipt jsonb;
  old_mode text:=current_setting('app.task7d_support_source_type',true);old_result text:=current_setting('app.task7d_support_notification_result',true);
begin
  if current_user<>'app_tenant_runtime' then raise exception 'TASK7D_SUPPORT_RUNTIME_REQUIRED'; end if;
  begin t:=nullif(current_setting('app.tenant_id',true),'')::uuid;p:=nullif(current_setting('app.property_id',true),'')::bigint;
  exception when invalid_text_representation or numeric_value_out_of_range then raise exception 'TASK7D_SUPPORT_CONTEXT_REQUIRED'; end;
  if t is null or p is null or p<1 or jsonb_typeof(p_source) is distinct from 'object' then raise exception 'TASK7D_SUPPORT_CONTEXT_OR_SOURCE_INVALID'; end if;
  if (p_source->>'tenant_id') is distinct from t::text or (p_source->>'property_id') is distinct from p::text then raise exception 'TASK7D_SUPPORT_OWNER_MISMATCH'; end if;
  if exists(select 1 from jsonb_object_keys(p_source) key where key not in ('tenant_id','property_id','hotel_slug','hotel_name','order_id','table_number','request_type','status','order_status','message','source','metadata','updated_at')) then raise exception 'TASK7D_SUPPORT_INPUT_INVALID'; end if;
  if coalesce(p_source->>'order_id','') !~ '^[1-9][0-9]*$' then raise exception 'TASK7D_SUPPORT_CANONICAL_SOURCE_REQUIRED'; end if;
  h:=p_source->>'hotel_slug';
  if h is null or h='' or h<>btrim(h) or not exists(select 1 from public.hotels where id=p and tenant_id=t and slug=h)
    or not exists(select 1 from public.orders where id=(p_source->>'order_id')::bigint and tenant_id=t and property_id=p and hotel_slug=h) then raise exception 'TASK7D_SUPPORT_CANONICAL_SOURCE_REQUIRED'; end if;
  if p_source->>'request_type' is null or p_source->>'request_type' not in ('bill','help') or p_source->>'status' is distinct from 'new' or p_source->>'source' is distinct from 'order_tracking'
    or jsonb_typeof(p_source->'metadata') is distinct from 'object' or p_source->>'message' is distinct from (case when p_source->>'request_type'='bill' then 'Customer requested the bill from the order tracking page.' else 'Customer requested staff help from the order tracking page.' end) then raise exception 'TASK7D_SUPPORT_INPUT_INVALID'; end if;
  perform public.task7d_support_notification_producer_preflight();
  perform set_config('app.task7d_support_source_type','support_request',true);
  perform set_config('app.task7d_support_notification_result','',true);
  begin
    insert into public.order_support_requests as x(tenant_id,property_id,hotel_slug,hotel_name,order_id,table_number,request_type,status,order_status,message,source,metadata,updated_at)
      values(t,p,h,coalesce(p_source->>'hotel_name',''),p_source->>'order_id',coalesce(p_source->>'table_number',''),p_source->>'request_type','new',coalesce(nullif(p_source->>'order_status',''),'new'),p_source->>'message','order_tracking',p_source->'metadata',coalesce((p_source->>'updated_at')::timestamptz,clock_timestamp())) returning id,to_jsonb(x) into source_id_value,s;
    receipt:=nullif(current_setting('app.task7d_support_notification_result',true),'')::jsonb;
    if jsonb_typeof(receipt) is distinct from 'object' or receipt->>'source_id' is distinct from source_id_value::text or coalesce(receipt->>'event_id','') !~ '^[1-9][0-9]*$' then raise exception 'TASK7D_SUPPORT_INSERT_RECEIPT_REQUIRED'; end if;
    select to_jsonb(e)||jsonb_build_object('id',e.id::text,'property_id',e.property_id::text) into n from public.notification_events e
      where e.id=(receipt->>'event_id')::bigint and e.tenant_id=t and e.property_id=p and e.hotel_slug=h and e.source_type='support_request' and e.source_id=source_id_value::text and e.event_type='support_request_created';
    if n is null then raise exception 'TASK7D_SUPPORT_NOTIFICATION_NOT_VISIBLE'; end if;
  exception when others then
    perform set_config('app.task7d_support_source_type',coalesce(old_mode,''),true);
    perform set_config('app.task7d_support_notification_result',coalesce(old_result,''),true);
    raise;
  end;
  perform set_config('app.task7d_support_source_type',coalesce(old_mode,''),true);
  perform set_config('app.task7d_support_notification_result',coalesce(old_result,''),true);
  return jsonb_build_object('source_record',s||jsonb_build_object('id',source_id_value::text,'property_id',p::text),'notification_event',n);
end $fn$;

create function public.task7d_support_notification_readiness()
returns jsonb language sql security definer set search_path=pg_catalog,public as $fn$
  select jsonb_build_object('schema_version',schema_version,'enabled',enabled,'min_event_id',min_event_id::text,'support_request_floor',support_request_floor::text,
    'shared_enabled',(select enabled from public.task7d_notification_worker_control where singleton),
    'pending_intents',(select count(*) from public.task7d_support_notification_intents where completed_at is null),
    'oldest_pending_seconds',(select coalesce(extract(epoch from clock_timestamp()-min(created_at)),0) from public.task7d_support_notification_intents where completed_at is null),
    'active_leases',(select count(*) from public.task7d_support_notification_intents i join public.task7d_notification_delivery_state d on d.event_id=i.event_id where i.completed_at is null and d.status='PROCESSING' and d.lease_until>clock_timestamp()),
    'dead_letters',(select count(*) from public.task7d_support_notification_intents i join public.task7d_notification_delivery_state d on d.event_id=i.event_id where i.completed_at is null and d.status='DEAD_LETTER'))
  from public.task7d_support_notification_control where singleton
$fn$;

create function public.task7d_list_support_notification_intents(p_limit integer default 25)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $fn$
declare c public.task7d_support_notification_control%rowtype;shared_floor bigint;result jsonb;
begin
  if p_limit is null or p_limit not between 1 and 25 then raise exception 'TASK7D_SUPPORT_LIMIT_INVALID'; end if;
  select * into c from public.task7d_support_notification_control where singleton and enabled for share;
  if not found then return '[]'::jsonb; end if;
  select min_event_id into shared_floor from public.task7d_notification_worker_control where singleton and enabled for share;
  if shared_floor is null then return '[]'::jsonb; end if;
  select coalesce(jsonb_agg(row_value order by created_at,event_id),'[]'::jsonb) into result from (
    select to_jsonb(n)||jsonb_build_object('id',n.id::text,'property_id',n.property_id::text) row_value,i.created_at,i.event_id
    from public.task7d_support_notification_intents i join public.notification_events n on n.id=i.event_id
    join public.hotels h on h.id=i.property_id and h.tenant_id=i.tenant_id and h.slug=i.hotel_slug
    left join public.task7d_notification_delivery_state d on d.event_id=i.event_id
    where i.completed_at is null and i.event_id>=c.min_event_id and i.event_id>=shared_floor and i.source_id>=c.support_request_floor
      and n.tenant_id=i.tenant_id and n.property_id=i.property_id and n.hotel_slug=i.hotel_slug and n.source_type='support_request' and n.source_id=i.source_id::text and n.event_type='support_request_created'
      and ((n.status in ('pending','failed') and (d.event_id is null or (d.status in ('READY','PROCESSING') and (d.attempt_count<12 or (d.status='PROCESSING' and d.attempt_count=12)) and d.available_at<=clock_timestamp() and (d.lease_until is null or d.lease_until<=clock_timestamp())
        and d.tenant_id=i.tenant_id and d.property_id=i.property_id and d.hotel_slug=i.hotel_slug and d.source_type='support_request' and d.source_id=i.source_id::text and d.event_type='support_request_created')))
        or (n.status in ('sent','skipped') and d.status='SUCCEEDED' and d.tenant_id=i.tenant_id and d.property_id=i.property_id and d.hotel_slug=i.hotel_slug and d.source_type='support_request' and d.source_id=i.source_id::text and d.event_type='support_request_created' and d.claimed_retry_count=n.retry_count))
    order by i.created_at,i.event_id limit p_limit
  ) candidates;
  return result;
end $fn$;

create function public.task7d_ack_support_notification_intent(p_event_id bigint)
returns boolean language plpgsql security definer set search_path=pg_catalog,public as $fn$
declare c public.task7d_support_notification_control%rowtype;n public.notification_events%rowtype;d public.task7d_notification_delivery_state%rowtype;i public.task7d_support_notification_intents%rowtype;
begin
  select * into c from public.task7d_support_notification_control where singleton and enabled and p_event_id>=min_event_id for share;
  if not found then return false; end if;
  perform 1 from public.task7d_notification_worker_control where singleton and enabled and p_event_id>=min_event_id for share;
  if not found then return false; end if;
  select * into n from public.notification_events where id=p_event_id for update;
  if not found or coalesce(n.status,'') not in ('sent','skipped') then return false; end if;
  select * into d from public.task7d_notification_delivery_state where event_id=p_event_id and status='SUCCEEDED' for share;
  if not found then return false; end if;
  select * into i from public.task7d_support_notification_intents where event_id=p_event_id for update;
  if not found or i.source_id<c.support_request_floor or n.tenant_id is distinct from i.tenant_id or n.property_id is distinct from i.property_id or n.hotel_slug is distinct from i.hotel_slug or n.source_type is distinct from 'support_request' or n.source_id is distinct from i.source_id::text or n.event_type is distinct from 'support_request_created'
    or d.tenant_id is distinct from i.tenant_id or d.property_id is distinct from i.property_id or d.hotel_slug is distinct from i.hotel_slug or d.source_type is distinct from 'support_request' or d.source_id is distinct from i.source_id::text or d.event_type is distinct from 'support_request_created' or d.claimed_retry_count is distinct from n.retry_count
    or not exists(select 1 from public.hotels where id=i.property_id and tenant_id=i.tenant_id and slug=i.hotel_slug) then return false; end if;
  update public.task7d_support_notification_intents set completed_at=coalesce(completed_at,clock_timestamp()) where event_id=p_event_id;
  return true;
end $fn$;

revoke all on function public.task7d_configure_support_notification_intents(boolean),public.task7d_record_support_notification_intent(),public.task7d_support_notification_producer_preflight(),public.task7d_create_support_source_with_intent(jsonb),public.task7d_support_notification_readiness(),public.task7d_list_support_notification_intents(integer),public.task7d_ack_support_notification_intent(bigint)
  from public,anon,authenticated,service_role,app_tenant_runtime,app_tenant_rpc_owner;
grant execute on function public.task7d_create_support_source_with_intent(jsonb),public.task7d_support_notification_producer_preflight() to app_tenant_runtime;
grant execute on function public.task7d_support_notification_readiness(),public.task7d_list_support_notification_intents(integer),public.task7d_ack_support_notification_intent(bigint) to service_role;
commit;
