-- Additive MANUAL TEST candidate. Original financial functions and triggers stay unchanged.
begin;
set local lock_timeout='2s';
set local statement_timeout='15s';
do $preflight$
begin
 if current_user<>'postgres' or not exists(select 1 from pg_roles where rolname=current_user and (rolsuper or rolbypassrls)) then raise exception 'TASK7D_OPERATOR_REQUIRED'; end if;
 if to_regclass('public.task7d_paid_order_notification_control') is not null or to_regclass('public.task7d_paid_order_notification_intents') is not null or exists(select 1 from pg_proc where pronamespace='public'::regnamespace and proname in('task7d_configure_paid_order_notification_intents','task7d_finalize_captured_payment_with_intent','task7d_paid_order_notification_readiness','task7d_list_paid_order_notification_intents','task7d_ack_paid_order_notification_intent','task7d_paid_order_delivery_admission')) then raise exception 'TASK7D_PAID_ORDER_ALREADY_PRESENT_REVIEW_VERIFY'; end if;
 if not exists(select 1 from pg_proc where oid=to_regprocedure('public.finalize_captured_payment(uuid,text,text,text,text,bigint,text,text,text,text)') and pg_get_userbyid(proowner)='postgres' and prosecdef and proconfig=array['search_path=public, pg_temp'] and md5(pg_get_functiondef(oid))='43d7d6822f8e0f55764319a6326d60c0' and octet_length(pg_get_functiondef(oid))=3493) then raise exception 'TASK7D_PAID_ORDER_ORIGINAL_FINALIZER_CHANGED'; end if;
 if exists(select 1 from(values('anon'),('authenticated'),('service_role'),('app_tenant_runtime'),('app_tenant_rpc_owner')) r(name) where has_function_privilege(r.name,'public.finalize_captured_payment(uuid,text,text,text,text,bigint,text,text,text,text)','EXECUTE') is distinct from (r.name='service_role')) then raise exception 'TASK7D_PAID_ORDER_FINALIZER_AUTHORITY_CHANGED'; end if;
 if exists(select 1 from(values('hotels'),('orders'),('notification_events'),('payment_intents'),('payment_attempts')) t(name) left join pg_class c on c.oid=to_regclass('public.'||t.name) where c.oid is null or pg_get_userbyid(c.relowner)<>'postgres' or not c.relrowsecurity or not c.relforcerowsecurity) then raise exception 'TASK7D_PAID_ORDER_BUSINESS_FORCE_RLS_REQUIRED'; end if;
 if exists(select 1 from(values('payment_intents'),('payment_attempts')) t(name) left join pg_attribute a on a.attrelid=to_regclass('public.'||t.name) and a.attname='id' and not a.attisdropped where a.attnum is null or a.atttypid<>'uuid'::regtype) then raise exception 'TASK7D_PAID_ORDER_UUID_SOURCES_REQUIRED'; end if;
 if (select count(*) from pg_roles where rolname in('app_tenant_runtime','app_tenant_rpc_owner') and not rolsuper and not rolbypassrls and not rolinherit and not rolcreatedb and not rolcreaterole and not rolreplication and (rolname<>'app_tenant_rpc_owner' or not rolcanlogin) and not has_schema_privilege(rolname,'public','CREATE'))<>2 then raise exception 'TASK7D_PAID_ORDER_TENANT_ROLES_UNSAFE'; end if;
 if to_regclass('public.task7d_staff_round_notification_control') is null then raise exception 'TASK7D_PAID_ORDER_PRIOR_SCHEMAS_REQUIRED'; end if;
 if (select count(*)<>1 or not coalesce(bool_and(not enabled and min_event_id is null and activated_at is null),false) from public.task7d_notification_worker_control)
 or (select count(*)<>1 or not coalesce(bool_and(not enabled and min_event_id is null and support_request_floor is null and activated_at is null),false) from public.task7d_support_notification_control)
 or (select count(*)<>1 or not coalesce(bool_and(not enabled and min_event_id is null and testimonial_floor is null and activated_at is null),false) from public.task7d_testimonial_notification_control)
 or (select count(*)<>1 or not coalesce(bool_and(not enabled and min_event_id is null and staff_round_floor is null and activated_at is null),false) from public.task7d_staff_round_notification_control) then raise exception 'TASK7D_PAID_ORDER_PRIOR_CONTROLS_NOT_PRISTINE'; end if;
end $preflight$;
create table public.task7d_paid_order_notification_control(
 singleton boolean primary key default true check(singleton),enabled boolean not null default false,
 min_event_id bigint check(min_event_id>0),activated_at timestamptz,schema_version integer not null default 1 check(schema_version=1),
 check(not enabled or(min_event_id is not null and activated_at is not null))
);
insert into public.task7d_paid_order_notification_control(singleton) values(true);
create table public.task7d_paid_order_notification_intents(
 payment_intent_id uuid primary key references public.payment_intents(id),event_id bigint not null unique references public.notification_events(id),
 tenant_id uuid not null,property_id bigint not null,hotel_slug text not null,order_id bigint not null references public.orders(id),
 source_id text not null,disposition text not null check(disposition in('READY','HISTORICAL_EXCLUDED')),
 excluded_reason text,created_at timestamptz not null default now(),completed_at timestamptz,
 foreign key(tenant_id,property_id) references public.hotels(tenant_id,id),check(source_id=order_id::text),
 check((disposition='READY' and excluded_reason is null)or(disposition='HISTORICAL_EXCLUDED' and excluded_reason='EVENT_BEFORE_SHARED_CUTOVER' and completed_at is not null))
);
create index task7d_paid_order_notification_pending_idx on public.task7d_paid_order_notification_intents(created_at,event_id) where completed_at is null;
alter table public.task7d_paid_order_notification_control enable row level security;
alter table public.task7d_paid_order_notification_control force row level security;
alter table public.task7d_paid_order_notification_intents enable row level security;
alter table public.task7d_paid_order_notification_intents force row level security;
revoke all on public.task7d_paid_order_notification_control,public.task7d_paid_order_notification_intents from public,anon,authenticated,service_role,app_tenant_runtime,app_tenant_rpc_owner;

create function public.task7d_configure_paid_order_notification_intents(p_enabled boolean)
returns jsonb language plpgsql security invoker set search_path=pg_catalog,public as $fn$
declare c public.task7d_paid_order_notification_control%rowtype;shared_floor bigint;
begin
 if current_user<>'postgres' then raise exception 'TASK7D_OPERATOR_REQUIRED';end if;
 if p_enabled is null then raise exception 'TASK7D_PAID_ORDER_CONFIG_INVALID';end if;
 select * into strict c from public.task7d_paid_order_notification_control where singleton for update;
 if exists(select 1 from public.task7d_paid_order_notification_intents i join public.task7d_notification_delivery_state d on d.event_id=i.event_id where d.status='PROCESSING' and d.lease_until>clock_timestamp())then raise exception 'TASK7D_ACTIVE_SENDERS_MUST_DRAIN';end if;
 if p_enabled then
  select min_event_id into shared_floor from public.task7d_notification_worker_control where singleton and enabled for share;
  if shared_floor is null then raise exception 'TASK7D_SHARED_GATE_MUST_ACTIVATE_FIRST';end if;
  if c.min_event_id is not null and c.min_event_id<>shared_floor then raise exception 'TASK7D_PAID_ORDER_SHARED_FLOOR_CHANGED';end if;
 end if;
 -- UUID source IDs have no numeric sequence. Admission applies only to new
 -- financial transitions through the enabled wrapper and retains the shared floor.
 update public.task7d_paid_order_notification_control set enabled=p_enabled,min_event_id=case when p_enabled then coalesce(c.min_event_id,shared_floor)else c.min_event_id end,activated_at=case when p_enabled then coalesce(c.activated_at,clock_timestamp())else c.activated_at end where singleton;
 return public.task7d_paid_order_notification_readiness();
end $fn$;

create function public.task7d_finalize_captured_payment_with_intent(p_intent_id uuid,p_provider text,p_merchant_ref text,p_provider_order_id text,p_provider_payment_id text,p_amount_minor bigint,p_currency text,p_provider_status text,p_evidence_source text,p_evidence_digest text)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $fn$
declare c public.task7d_paid_order_notification_control%rowtype;shared_floor bigint;pi public.payment_intents%rowtype;o public.orders%rowtype;n public.notification_events%rowtype;r jsonb;payload_value jsonb;disposition_value text;receipt jsonb;
begin
 if not(current_setting('role',true)='service_role' or(coalesce(current_setting('role',true),'none')='none' and session_user='service_role'))then raise exception 'TASK7D_PAID_ORDER_SERVICE_REQUIRED';end if;
 select * into c from public.task7d_paid_order_notification_control where singleton and enabled for share;if not found then raise exception 'TASK7D_PAID_ORDER_INTENT_DISABLED';end if;
 select min_event_id into shared_floor from public.task7d_notification_worker_control where singleton and enabled for share;
 if shared_floor is null or c.min_event_id is distinct from shared_floor then raise exception 'TASK7D_PAID_ORDER_SHARED_GATE_REQUIRED';end if;
 if p_provider is null or p_merchant_ref is null or p_provider_order_id is null or p_provider_payment_id is null or p_amount_minor is null or p_currency is null or p_provider_status is null or p_evidence_source is null or p_evidence_digest is null or p_evidence_digest!~'^[a-f0-9]{64}$' or length(p_evidence_source)not between 1 and 100 then raise exception 'TASK7D_PAID_ORDER_CAPTURE_INPUT_INVALID';end if;
 select * into pi from public.payment_intents where id=p_intent_id for update;
 if not found then raise exception using errcode='P0002',message='PAYMENT_INTENT_NOT_FOUND';end if;
 if pi.business_order_id is not null then
  select * into o from public.orders where id::text=pi.business_order_id and hotel_slug=pi.hotel_slug for update;
  if found and(o.tenant_id is distinct from pi.tenant_id or o.property_id is distinct from pi.property_id or not exists(select 1 from public.hotels where id=pi.property_id and tenant_id=pi.tenant_id and slug=pi.hotel_slug))then raise exception 'TASK7D_PAID_ORDER_CANONICAL_SOURCE_INVALID';end if;
 end if;
 r:=public.finalize_captured_payment(p_intent_id,p_provider,p_merchant_ref,p_provider_order_id,p_provider_payment_id,p_amount_minor,p_currency,p_provider_status,p_evidence_source,p_evidence_digest);
 if r->'ok' is distinct from 'true'::jsonb or jsonb_typeof(r->'idempotent')is distinct from 'boolean' or jsonb_typeof(r->'orderUpdated')is distinct from 'boolean' then raise exception 'TASK7D_PAID_ORDER_FINALIZER_RESULT_INVALID';end if;
 if r->'idempotent'='true'::jsonb or r->'orderUpdated'<>'true'::jsonb then return r||jsonb_build_object('notification_intent_persisted',false,'notification_disposition',null,'notification_event',null);end if;
 select * into pi from public.payment_intents where id=p_intent_id;
 select * into o from public.orders where id::text=pi.business_order_id and tenant_id=pi.tenant_id and property_id=pi.property_id and hotel_slug=pi.hotel_slug;
 if not found or pi.status<>'PAID' or lower(coalesce(o.payment_status,''))<>'paid' or pi.provider_payment_id is distinct from p_provider_payment_id or o.gateway_payment_id is distinct from p_provider_payment_id or not exists(select 1 from public.payment_attempts a where a.payment_intent_id=pi.id and a.accepted and a.provider=pi.provider and a.merchant_ref=pi.merchant_ref and a.provider_order_id=pi.provider_order_id and a.provider_payment_id=pi.provider_payment_id and a.amount_minor=pi.expected_amount_minor and a.currency=pi.currency and lower(a.provider_status)='captured' and a.evidence_source=p_evidence_source and a.evidence_digest=p_evidence_digest)then raise exception 'TASK7D_PAID_ORDER_CAPTURE_PROOF_REQUIRED';end if;
 -- Serialize the original callback's initial-card winner; do not enrich it.
 select * into n from public.notification_events where hotel_slug=o.hotel_slug and source_type='order' and source_id=o.id::text and event_type='order_created' and(dedupe_key='order:'||o.id::text||':order_created:' or(dedupe_key is null and coalesce(payload->>'eventType','')<>'order_items_added')) order by id limit 1 for update;
 if not found then
  payload_value:=jsonb_build_object('orderId',o.id,'hotelName',coalesce(o.hotel_name,''),'customerName',coalesce(o.customer_name,''),'customerPhone',coalesce(o.customer_phone,''),'customerAddress',coalesce(o.customer_address,''),'paymentMethod',coalesce(nullif(o.payment_method,''),'Online Payment'),'paymentStatus',coalesce(nullif(o.payment_status,''),'paid'),'billingStatus',nullif(o.billing_status,''),'note',coalesce(o.note,''),'items',case when jsonb_typeof(o.items)='array'then o.items else '[]'::jsonb end,'totals',case when jsonb_typeof(o.totals)in('array','object')then o.totals else '{}'::jsonb end,'whatsappMessage',coalesce(o.whatsapp_message,''),'orderContext',jsonb_build_object('orderType',coalesce(o.order_type,''),'tableNumber',coalesce(o.table_number,''),'orderSource',coalesce(o.order_source,'')),'status',coalesce(nullif(o.status,''),'new'));
  insert into public.notification_events(tenant_id,property_id,hotel_slug,source_type,source_id,event_type,dedupe_key,delivery_channel,status,payload)values(o.tenant_id,o.property_id,o.hotel_slug,'order',o.id::text,'order_created','order:'||o.id::text||':order_created:','internal','pending',payload_value)on conflict(hotel_slug,dedupe_key)where dedupe_key is not null do nothing returning * into n;
  if not found then select * into n from public.notification_events where hotel_slug=o.hotel_slug and dedupe_key='order:'||o.id::text||':order_created:' for update;end if;
 end if;
 if n.id is null or n.tenant_id is distinct from o.tenant_id or n.property_id is distinct from o.property_id then raise exception 'TASK7D_PAID_ORDER_CARD_SCOPE_INVALID';end if;
 disposition_value:=case when n.id<shared_floor then 'HISTORICAL_EXCLUDED' else 'READY' end;
 if disposition_value='READY' and(n.dedupe_key is distinct from 'order:'||o.id::text||':order_created:' or jsonb_typeof(n.payload)is distinct from 'object' or n.payload->>'orderId' is distinct from o.id::text or n.payload->>'eventType'='order_items_added')then raise exception 'TASK7D_PAID_ORDER_CARD_PAYLOAD_INVALID';end if;
 insert into public.task7d_paid_order_notification_intents(payment_intent_id,event_id,tenant_id,property_id,hotel_slug,order_id,source_id,disposition,excluded_reason,completed_at)values(pi.id,n.id,o.tenant_id,o.property_id,o.hotel_slug,o.id,o.id::text,disposition_value,case when disposition_value='HISTORICAL_EXCLUDED'then 'EVENT_BEFORE_SHARED_CUTOVER'end,case when disposition_value='HISTORICAL_EXCLUDED'then clock_timestamp()end);
 receipt:=to_jsonb(n)||jsonb_build_object('id',n.id::text,'property_id',n.property_id::text);
 return r||jsonb_build_object('notification_intent_persisted',true,'notification_disposition',disposition_value,'notification_event',receipt);
end $fn$;

create function public.task7d_paid_order_delivery_admission(p_event_id bigint,p_tenant_id uuid,p_property_id bigint,p_hotel_slug text,p_source_id text)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $fn$
declare n public.notification_events%rowtype;o public.orders%rowtype;i public.task7d_paid_order_notification_intents%rowtype;c public.task7d_paid_order_notification_control%rowtype;shared_floor bigint;managed boolean;
begin
 select * into n from public.notification_events where id=p_event_id and tenant_id=p_tenant_id and property_id=p_property_id and hotel_slug=p_hotel_slug and source_type='order' and source_id=p_source_id and event_type='order_created';
 if not found then return jsonb_build_object('admission','not_admitted');end if;
 select * into o from public.orders where id::text=n.source_id and tenant_id=n.tenant_id and property_id=n.property_id and hotel_slug=n.hotel_slug;
 if not found then return jsonb_build_object('admission','not_admitted');end if;
 if n.payload->>'eventType'='order_items_added' and exists(select 1 from public.order_rounds r where r.order_id=n.source_id and r.tenant_id=n.tenant_id and r.property_id=n.property_id and r.hotel_slug=n.hotel_slug and to_jsonb(r.sequence_number)=n.payload->'roundSequence' and n.dedupe_key='order:'||n.source_id||':order_items_added:'||r.sequence_number::text)then return jsonb_build_object('admission','unmanaged');end if;
 managed:=nullif(o.payment_gateway,'')is not null or nullif(o.gateway_order_id,'')is not null or lower(coalesce(o.status,''))in('payment_pending','payment_failed')or exists(select 1 from public.payment_intents p where p.business_order_id=o.id::text and p.tenant_id=o.tenant_id and p.property_id=o.property_id and p.hotel_slug=o.hotel_slug);
 if not managed then return jsonb_build_object('admission','unmanaged');end if;
 select * into c from public.task7d_paid_order_notification_control where singleton for share;
 select min_event_id into shared_floor from public.task7d_notification_worker_control where singleton and enabled for share;
 if not c.enabled or shared_floor is null or c.min_event_id is distinct from shared_floor then return jsonb_build_object('admission','disabled');end if;
 if n.id<shared_floor then return jsonb_build_object('admission','historical_excluded');end if;
 if lower(coalesce(o.payment_status,''))<>'paid' then return jsonb_build_object('admission','pending_payment');end if;
 select * into i from public.task7d_paid_order_notification_intents where event_id=n.id and order_id=o.id and tenant_id=o.tenant_id and property_id=o.property_id and hotel_slug=o.hotel_slug and source_id=n.source_id;
 if not found then return jsonb_build_object('admission','not_admitted');end if;
 if i.disposition='HISTORICAL_EXCLUDED'then return jsonb_build_object('admission','historical_excluded');end if;
 if n.dedupe_key is distinct from 'order:'||o.id::text||':order_created:' or n.payload->>'orderId' is distinct from o.id::text or not exists(select 1 from public.payment_intents p where p.id=i.payment_intent_id and p.tenant_id=i.tenant_id and p.property_id=i.property_id and p.hotel_slug=i.hotel_slug and p.business_order_id=i.source_id and p.status='PAID' and p.provider_order_id=o.gateway_order_id and p.provider_payment_id=o.gateway_payment_id and exists(select 1 from public.payment_attempts a where a.payment_intent_id=p.id and a.accepted and a.provider=p.provider and a.merchant_ref=p.merchant_ref and a.provider_order_id=p.provider_order_id and a.provider_payment_id=p.provider_payment_id and a.amount_minor=p.expected_amount_minor and a.currency=p.currency and lower(a.provider_status)='captured'))then return jsonb_build_object('admission','not_admitted');end if;
 return jsonb_build_object('admission','ready');
end $fn$;

create function public.task7d_paid_order_notification_readiness()
returns jsonb language sql security definer set search_path=pg_catalog,public as $fn$
 select jsonb_build_object('enabled',enabled,'schema_version',schema_version,'min_event_id',min_event_id::text,'activated_at',activated_at,'pending',(select count(*)from public.task7d_paid_order_notification_intents where disposition='READY' and completed_at is null),'historical_excluded',(select count(*)from public.task7d_paid_order_notification_intents where disposition='HISTORICAL_EXCLUDED'))from public.task7d_paid_order_notification_control where singleton;
$fn$;
create function public.task7d_list_paid_order_notification_intents(p_limit integer default 25)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $fn$
declare result jsonb;
begin
 select coalesce(jsonb_agg(row_value order by created_at,event_id),'[]'::jsonb)into result from(
  select to_jsonb(n)||jsonb_build_object('id',n.id::text,'property_id',n.property_id::text)row_value,i.created_at,i.event_id from public.task7d_paid_order_notification_intents i join public.notification_events n on n.id=i.event_id left join public.task7d_notification_delivery_state d on d.event_id=n.id
  where i.disposition='READY' and i.completed_at is null and public.task7d_paid_order_delivery_admission(n.id,i.tenant_id,i.property_id,i.hotel_slug,i.source_id)->>'admission'='ready'
  and ((n.status in('pending','failed')and(d.event_id is null or(d.status in('READY','PROCESSING')and(d.attempt_count<12 or(d.status='PROCESSING'and d.attempt_count=12))and d.available_at<=clock_timestamp()and(d.lease_until is null or d.lease_until<=clock_timestamp())and d.tenant_id=i.tenant_id and d.property_id=i.property_id and d.hotel_slug=i.hotel_slug and d.source_type='order'and d.source_id=i.source_id and d.event_type='order_created')))
    or(n.status in('sent','skipped')and d.status='SUCCEEDED'and d.claimed_retry_count=n.retry_count and d.tenant_id=i.tenant_id and d.property_id=i.property_id and d.hotel_slug=i.hotel_slug and d.source_type='order'and d.source_id=i.source_id and d.event_type='order_created'))
  order by i.created_at,i.event_id limit greatest(1,least(coalesce(p_limit,25),25))
 )q;return result;
end $fn$;
create function public.task7d_ack_paid_order_notification_intent(p_event_id bigint)
returns boolean language plpgsql security definer set search_path=pg_catalog,public as $fn$
declare i public.task7d_paid_order_notification_intents%rowtype;n public.notification_events%rowtype;
begin
 select * into i from public.task7d_paid_order_notification_intents where event_id=p_event_id for update;if not found or i.disposition<>'READY'then return false;end if;
 select * into n from public.notification_events where id=p_event_id;
 if n.status not in('sent','skipped')or public.task7d_paid_order_delivery_admission(n.id,i.tenant_id,i.property_id,i.hotel_slug,i.source_id)->>'admission'<>'ready'or not exists(select 1 from public.task7d_notification_delivery_state d where d.event_id=n.id and d.status='SUCCEEDED'and d.claimed_retry_count=n.retry_count and d.tenant_id=i.tenant_id and d.property_id=i.property_id and d.hotel_slug=i.hotel_slug and d.source_type='order'and d.source_id=i.source_id and d.event_type='order_created')then return false;end if;
 update public.task7d_paid_order_notification_intents set completed_at=coalesce(completed_at,clock_timestamp())where event_id=p_event_id;return true;
end $fn$;
revoke all on function public.task7d_configure_paid_order_notification_intents(boolean),public.task7d_finalize_captured_payment_with_intent(uuid,text,text,text,text,bigint,text,text,text,text),public.task7d_paid_order_delivery_admission(bigint,uuid,bigint,text,text),public.task7d_paid_order_notification_readiness(),public.task7d_list_paid_order_notification_intents(integer),public.task7d_ack_paid_order_notification_intent(bigint)from public,anon,authenticated,service_role,app_tenant_runtime,app_tenant_rpc_owner;
grant execute on function public.task7d_finalize_captured_payment_with_intent(uuid,text,text,text,text,bigint,text,text,text,text),public.task7d_paid_order_delivery_admission(bigint,uuid,bigint,text,text),public.task7d_paid_order_notification_readiness(),public.task7d_list_paid_order_notification_intents(integer),public.task7d_ack_paid_order_notification_intent(bigint)to service_role;
commit;
