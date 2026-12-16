\set ON_ERROR_STOP on
-- PostgreSQL 17, isolated empty database. All changes roll back.
begin;
create role saas_control_owner nologin noinherit;
create role app_tenant_runtime;
create role anon;
create role authenticated;
create role service_role;
create schema saas_control authorization saas_control_owner;
create table public.hotels (id bigint primary key, tenant_id uuid, slug text, is_active boolean default false);
insert into public.hotels select n,gen_random_uuid(),'fixture-'||n,false from generate_series(1,3) n;
create table public.hotel_feature_settings (tenant_id uuid,property_id bigint,hotel_slug text,enable_room_module boolean,
 enable_food_module boolean,enable_room_booking boolean default false,enable_room_service boolean default false,
 enable_combined_billing boolean default false,enable_food_reports boolean default false,enable_room_reports boolean default false,
 enable_combined_reports boolean default false, version bigint default 1,updated_at timestamptz);
create table public.hotel_ordering_settings(tenant_id uuid,property_id bigint,hotel_slug text,
 staff_ordering_enabled boolean default false,customer_ordering_enabled boolean default false,updated_at timestamptz);
create table public.hotel_room_tax_settings(tenant_id uuid, property_id bigint,hotel_slug text,is_configured boolean);
create table public.room_bookings(tenant_id uuid, property_id bigint, booking_status text);
insert into public.hotel_feature_settings select tenant_id,id,slug,id<>3,id<>2 from public.hotels;
insert into public.hotel_ordering_settings select tenant_id,id,slug from public.hotels;
alter table public.hotel_feature_settings enable row level security;
alter table public.hotel_ordering_settings enable row level security;
alter table public.hotel_room_tax_settings enable row level security;
create policy setting_owner on public.hotel_feature_settings for select to saas_control_owner using (tenant_id=current_setting('saas.tenant_id')::uuid);
create policy ordering_owner on public.hotel_ordering_settings to saas_control_owner using (tenant_id=current_setting('saas.tenant_id')::uuid);
grant select on public.hotels,public.room_bookings to saas_control_owner;
grant select(tenant_id,property_id,hotel_slug,enable_room_module,enable_food_module) on public.hotel_feature_settings to saas_control_owner;
grant select(tenant_id,property_id,hotel_slug) on public.hotel_ordering_settings to saas_control_owner;
set local role saas_control_owner;
create table saas_control.tenant_lifecycle as select tenant_id,id property_id,'ready_for_review'::text as state,
 (array['hotel_restaurant','hotel','restaurant'])[id] business_type, 1 revision, now() updated_at from public.hotels;
create table saas_control.contracts as select tenant_id,id,'{"capabilities":{"pms":true,"pos":true,"reporting":true}}'::jsonb snapshot from public.hotels;
create table saas_control.subscriptions as select tenant_id,id contract_id from public.hotels;
create function saas_control.subscription_projection(uuid) returns jsonb language sql as $$ select '{"status":"trialing"}'::jsonb $$;
create function saas_control.authorize(uuid,bigint,text,uuid) returns bigint language sql as $$ select case when set_config('saas.tenant_id',$4::text,true) is not null then 1 end::bigint $$;
create function saas_control.digest(jsonb) returns text language sql as $$select encode(sha256(convert_to($1::text,'UTF8')),'hex')$$;
create function saas_control.fail(text) returns void language plpgsql as $$begin raise exception '%',$1;end$$;
create function saas_control.shape(v jsonb,k text[],o text[] default '{}') returns void language plpgsql as $$
begin if not(v ?& k) or v-(k||o)<>'{}' then raise exception 'TASK8_INVALID_FIELDS';end if;end$$;
create function saas_control.tenant_projection(l saas_control.tenant_lifecycle) returns jsonb language sql as $$select to_jsonb(l)$$;
-- Stub only the already-tested canonical command envelope.
create function saas_control.execute(session_uuid uuid,session_version bigint,operation text,payload jsonb,idempotency_key text,stepup_token text)
returns jsonb language plpgsql security definer set search_path=pg_catalog,saas_control as $$
declare tid uuid:=(payload->>'tenantId')::uuid; l saas_control.tenant_lifecycle; pid bigint;
 result jsonb; target_state text; reason text; n bigint; before_data jsonb:='{}'; after_data jsonb;
begin
 perform saas_control.authorize(session_uuid,session_version,operation,tid);
 select * into strict l from saas_control.tenant_lifecycle where tenant_id=tid for update;
 pid:=l.property_id;
 if operation='tenants.get' then
   return jsonb_build_object('tenant',saas_control.tenant_projection(l),'readiness',true);
 end if;
 perform saas_control.shape(payload,array['tenantId','revision','state','reason']);
 target_state:=payload->>'state'; reason:=payload->>'reason';
 if l.state=target_state then result:=jsonb_build_object('tenantId',tid,'state',l.state,'revision',l.revision,'unchanged',true);
 else
   update saas_control.tenant_lifecycle set state=target_state,revision=revision+1 where tenant_id=tid;
   result:='{}';
 end if;
 after_data:=result||jsonb_build_object('reason',reason);
 return after_data;
end $$;
reset role;
\ir ../supabase/migrations/20261216120000_private_operations.sql
do $test$
declare row record; input jsonb; ops jsonb; v jsonb; j jsonb; sid uuid:=gen_random_uuid();
begin
 for row in select * from public.hotels order by id loop
  input:=jsonb_build_object('tenantId',row.tenant_id,'state','approved_for_test','revision',1,'reason','Fixture private test');
  ops:=saas_control.execute(sid,1,'tenants.get',input,null,null)->'operations';
  assert ops->>'propertyId'=row.id::text and ops is not null;
  v:=jsonb_build_object('roomBooking',row.id<>3,'roomService',row.id=1,'combinedBilling',row.id=1,'roomReports',row.id<>3,
   'foodReports',row.id<>2,'combinedReports',row.id=1,'staffOrdering',row.id<>2);
  input:=input||jsonb_build_object('operations',jsonb_build_object('settings',v,'propertyId',row.id::text,'etag',ops->>'etag'));
  begin
   perform saas_control.execute(sid,1,'lifecycle.transition',jsonb_set(input,'{operations,propertyId}','"999"'),null,null);
   raise exception 'cross-property accepted';
  exception when others then if sqlerrm<>'TASK8_INVALID_FIELDS' then raise;end if;end;
  begin
   perform saas_control.execute(sid,1,'lifecycle.transition',jsonb_set(input,'{operations,settings,roomService}',to_jsonb(row.id<>1)),null,null);
   raise exception 'bad pairing accepted';
  exception when others then if sqlerrm<>'TASK8_OPERATION_SETTINGS_INVALID' then raise;end if;end;
  j:=saas_control.execute(sid,1,'lifecycle.transition',input,null,null);
  assert j->'operations'=v;
  begin
   perform saas_control.execute(sid,1,'lifecycle.transition',input,null,null);
   raise exception 'stale settings accepted';
  exception when others then if sqlerrm<>'TASK8_SETTINGS_CONFLICT' then raise;end if;end;
  ops:=saas_control.execute(sid,1,'tenants.get',input,null,null)->'operations';
  assert ops->'settings'=v;
  assert not exists(select from public.hotel_feature_settings where property_id>row.id and enable_room_booking);
  input:=jsonb_set(input,'{operations,etag}',ops->'etag');
  input:=jsonb_set(input,'{operations,settings,roomReports}','false');
  j:=saas_control.execute(sid,1,'lifecycle.transition',input,null,null);
  assert j->>'revision'='3';
 end loop;
 assert not exists(select from public.hotels where is_active);
 assert not exists(select from public.hotel_ordering_settings where customer_ordering_enabled);
 assert not has_function_privilege('app_tenant_runtime','saas_control.private_operations(uuid,bigint)','execute');
end $test$;
\ir ../scripts/saas/recovery/restore-private-operations.sql
rollback;
