-- Atomic private setup for both first approval and later edits.
-- No PUBLIC grants, public order flags, hotel activation or payment writes.
set local lock_timeout='3s';
set local statement_timeout='30s';
do $access$
begin
  if current_user <> 'postgres' or not exists (
    select from pg_roles where rolname='saas_control_owner'
      and not (rolcanlogin or rolsuper or rolbypassrls or rolcreaterole or rolcreatedb)
  ) or exists (
    select from pg_auth_members where roleid='saas_control_owner'::regrole
      and (inherit_option or set_option or grantor=current_user::regrole)
  ) or not exists (
    select from pg_proc where oid='saas_control.execute(uuid,bigint,text,jsonb,text,text)'::regprocedure
      and proowner='saas_control_owner'::regrole and prosecdef
  ) then raise exception 'Unexpected control plane role or operator'; end if;
  grant saas_control_owner to postgres with admin false, inherit false, set true granted by postgres;
end
$access$;

grant select(enable_room_booking,enable_room_service,enable_combined_billing,enable_food_reports,
  enable_room_reports,enable_combined_reports,version),
  update(enable_room_booking,enable_room_service,enable_combined_billing,enable_food_reports,
  enable_room_reports,enable_combined_reports,version,updated_at)
  on public.hotel_feature_settings to saas_control_owner;
grant select(staff_ordering_enabled),update(staff_ordering_enabled,updated_at)
  on public.hotel_ordering_settings to saas_control_owner;
grant select(tenant_id,property_id,hotel_slug,is_configured)
  on public.hotel_room_tax_settings to saas_control_owner;
create policy private_ops_tax_status on public.hotel_room_tax_settings for select to saas_control_owner
  using(tenant_id=nullif(current_setting('saas.tenant_id',true),'')::uuid);
create policy private_ops_feature_update on public.hotel_feature_settings for update to saas_control_owner
  using(tenant_id=nullif(current_setting('saas.tenant_id',true),'')::uuid)
  with check(tenant_id=nullif(current_setting('saas.tenant_id',true),'')::uuid);

set local role saas_control_owner;

create function saas_control.private_operations(tid uuid,pid bigint) returns jsonb
language sql stable set search_path=pg_catalog,saas_control as $$
  select jsonb_build_object('propertyId',h.id::text,'slug',h.slug,'settings',v.flags,
    'etag',saas_control.digest(jsonb_build_array(v.flags,s.contract_id,f.version)),
    'rooms',f.enable_room_module and l.business_type in ('hotel','hotel_restaurant') and c.snapshot#>>'{capabilities,pms}'='true',
    'food',f.enable_food_module and l.business_type in ('restaurant','hotel_restaurant') and c.snapshot#>>'{capabilities,pos}'='true',
    'reporting',c.snapshot#>>'{capabilities,reporting}'='true',
    'combined',l.business_type='hotel_restaurant',
    'taxConfigured',exists(select from public.hotel_room_tax_settings t where t.tenant_id=tid and t.property_id=pid
      and t.hotel_slug=h.slug and t.is_configured),
    'openBookings',exists(select from public.room_bookings b where b.tenant_id=tid and b.property_id=pid
      and b.booking_status in ('pending','confirmed','checked_in')))
  from saas_control.tenant_lifecycle l join public.hotels h on h.tenant_id=l.tenant_id and h.id=l.property_id
  join saas_control.subscriptions s on s.tenant_id=l.tenant_id
  join saas_control.contracts c on c.id=s.contract_id and c.tenant_id=l.tenant_id
  join public.hotel_feature_settings f on f.tenant_id=tid and f.property_id=pid and f.hotel_slug=h.slug
  join public.hotel_ordering_settings o on o.tenant_id=tid and o.property_id=pid and o.hotel_slug=h.slug
  cross join lateral (select jsonb_build_object(
    'roomBooking',f.enable_room_booking,'staffOrdering',o.staff_ordering_enabled,
    'roomService',f.enable_room_service,'combinedBilling',f.enable_combined_billing,
    'foodReports',f.enable_food_reports,'roomReports',f.enable_room_reports,
    'combinedReports',f.enable_combined_reports) as flags) v
  where l.tenant_id=tid and l.property_id=pid and h.is_active=false
$$;

-- Caller holds the lifecycle lock and has checked the session, revision and a
-- one-time proof for the exact complete payload. Require onboarding grants too.
create function saas_control.save_private_operations(sid uuid,sv bigint,tid uuid,pid bigint,ops jsonb)
returns jsonb language plpgsql set search_path=pg_catalog,saas_control as $$
declare
  snap jsonb; v jsonb:=ops->'settings'; slug text;
  rooms boolean; food boolean; reports boolean; is_combo boolean;
  booking boolean; ordering boolean; service boolean; billing boolean;
begin
  perform saas_control.authorize(sid,sv,'onboarding.save',tid);
  perform saas_control.shape(ops,array['propertyId','etag','settings']);
  perform saas_control.shape(v,array['roomBooking','staffOrdering','roomService','combinedBilling','roomReports','foodReports','combinedReports']);
  if v is null or jsonb_typeof(v)<>'object' or exists(select from jsonb_each(v) where jsonb_typeof(value)<>'boolean')
      or ops->>'propertyId' is distinct from pid::text then perform saas_control.fail('TASK8_INVALID_FIELDS'); end if;
  perform 1 from public.hotel_feature_settings where tenant_id=tid and property_id=pid for update;
  perform 1 from public.hotel_ordering_settings where tenant_id=tid and property_id=pid for update;
  snap:=saas_control.private_operations(tid,pid);
  if snap is null or ops->>'etag' is distinct from snap->>'etag' then perform saas_control.fail('TASK8_SETTINGS_CONFLICT'); end if;
  if not coalesce((saas_control.subscription_projection(tid)->>'status') in ('trialing','test_active','complimentary'),false)
    then perform saas_control.fail('TASK8_SUBSCRIPTION_REQUIRED'); end if;
  slug:=snap->>'slug';
  rooms:=coalesce((snap->>'rooms')::boolean,false);
  food:=coalesce((snap->>'food')::boolean,false);
  reports:=coalesce((snap->>'reporting')::boolean,false);
  is_combo:=(snap->>'combined')::boolean;
  booking:=(v->>'roomBooking')::boolean; ordering:=(v->>'staffOrdering')::boolean;
  service:=(v->>'roomService')::boolean; billing:=(v->>'combinedBilling')::boolean;
  if (booking and not rooms) or (ordering and not food)
    or (service and not (booking and food and is_combo)) or billing<>service
    or (booking and is_combo and not billing)
    or ((v->>'roomReports')::boolean and not (reports and rooms))
    or ((v->>'foodReports')::boolean and not (reports and food))
    or ((v->>'combinedReports')::boolean and not (reports and rooms and food and is_combo))
    then perform saas_control.fail('TASK8_OPERATION_SETTINGS_INVALID'); end if;
  if (snap->>'openBookings')::boolean and not booking and (snap#>>'{settings,roomBooking}')::boolean
    then perform saas_control.fail('TASK8_OPEN_STAYS_CONFLICT'); end if;
  update public.hotel_feature_settings set enable_room_booking=booking,enable_room_service=service,
    enable_combined_billing=billing,enable_food_reports=(v->>'foodReports')::boolean,
    enable_room_reports=(v->>'roomReports')::boolean,enable_combined_reports=(v->>'combinedReports')::boolean,
    version=version+1,updated_at=clock_timestamp()
    where tenant_id=tid and property_id=pid and hotel_slug=slug;
  if not found then perform saas_control.fail('TASK8_SETTINGS_CONFLICT'); end if;
  update public.hotel_ordering_settings set staff_ordering_enabled=ordering,updated_at=clock_timestamp()
    where tenant_id=tid and property_id=pid and hotel_slug=slug;
  if not found then perform saas_control.fail('TASK8_SETTINGS_CONFLICT'); end if;
  return snap->'settings';
end $$;
revoke all on function saas_control.private_operations(uuid,bigint),
  saas_control.save_private_operations(uuid,bigint,uuid,bigint,jsonb) from public,app_tenant_runtime,anon,authenticated,service_role;


-- Patch only the named branches of the deployed function and fail on schema drift.
do $patch$
declare def text:=pg_get_functiondef('saas_control.execute(uuid,bigint,text,jsonb,text,text)'::regprocedure);
  part text; replacement text;
begin
  part:=$old$'tenant',saas_control.tenant_projection(l),$old$;
  replacement:=$new$'tenant',saas_control.tenant_projection(l),'operations',saas_control.private_operations(tid,pid),$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  part:=$old$perform saas_control.shape(payload,array['tenantId','revision','state','reason']);$old$;
  replacement:=$new$perform saas_control.shape(payload,array['tenantId','revision','state','reason'],array['operations']);$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  part:=$old$if l.state=target_state then result:=jsonb_build_object('tenantId',tid,'state',l.state,'revision',l.revision,'unchanged',true);$old$;
  replacement:=$new$if payload ? 'operations' then
      if tid is null or pid is null or target_state is distinct from 'approved_for_test'
        or l.state not in ('ready_for_review','approved_for_test') or coalesce(length(btrim(reason)),0)<8
        then perform saas_control.fail('TASK8_TRANSITION_DENIED'); end if;
      before_data:=before_data||jsonb_build_object('operations',
        saas_control.save_private_operations(session_uuid,session_version,tid,pid,payload->'operations'));
    end if;
    if l.state=target_state and payload ? 'operations' then
      update saas_control.tenant_lifecycle set revision=revision+1,updated_at=clock_timestamp() where tenant_id=tid returning revision into n;
      result:=jsonb_build_object('tenantId',tid,'state',l.state,'revision',n,'productionActivationApproved',false);
    elsif l.state=target_state then result:=jsonb_build_object('tenantId',tid,'state',l.state,'revision',l.revision,'unchanged',true);$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  part:=$old$after_data:=result||jsonb_build_object('reason',reason);$old$;
  replacement:=$new$if payload ? 'operations' then
      result:=result||jsonb_build_object('settingsSlug',saas_control.private_operations(tid,pid)->>'slug','operations',payload#>'{operations,settings}');
    end if;
    after_data:=result||jsonb_build_object('reason',reason);$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  execute def;
end
$patch$;
reset role;
revoke saas_control_owner from postgres granted by postgres restrict;
do $end$
begin
  if exists(select from pg_auth_members where roleid='saas_control_owner'::regrole
      and (inherit_option or set_option or grantor=current_user::regrole))
    then raise exception 'Unexpected residual control plane grants'; end if;
end
$end$;
