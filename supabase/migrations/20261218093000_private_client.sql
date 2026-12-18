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


grant select(customer_ordering_enabled,whatsapp_ordering_enabled,secure_online_payment_enabled,manual_upi_payment_enabled)
  on public.hotel_ordering_settings to saas_control_owner;
set local role saas_control_owner;
alter table saas_control.tenant_lifecycle add column verified_owner_id bigint, add column private_client_at timestamptz;

-- Preserve the current approval state and commercial window. The client marker is
-- permanent across suspension. Only a verified setup on an unused property qualifies.
alter function saas_control.private_operations(uuid,bigint) rename to operational_flags;
create function saas_control.private_operations(tid uuid,pid bigint) returns jsonb
language sql stable set search_path=pg_catalog,saas_control as $$
  select saas_control.operational_flags(tid,pid)||jsonb_build_object(
    'privateClient',l.private_client_at is not null,
    'ownerVerified',l.recovery_owner is null and exists(select from public.hotel_staff_access f
      where f.tenant_id=tid and f.property_id=pid and f.role='owner' and f.is_active and f.id=l.verified_owner_id))
  from saas_control.tenant_lifecycle l where l.tenant_id=tid and l.property_id=pid
$$;
alter function saas_control.save_private_operations(uuid,bigint,uuid,bigint,jsonb) rename to save_operational_flags;
create function saas_control.save_private_operations(sid uuid,sv bigint,tid uuid,pid bigint,ops jsonb)
returns jsonb language plpgsql set search_path=pg_catalog,saas_control as $$
declare snap jsonb; confirm jsonb:=ops->'client'; previous jsonb;
begin
  if not (ops ? 'client') then return saas_control.save_operational_flags(sid,sv,tid,pid,ops); end if;
  perform saas_control.authorize(sid,sv,'owner.assign',tid);
  perform saas_control.authorize(sid,sv,'onboarding.save',tid);
  perform saas_control.shape(confirm,array['propertySlug','verified']);
  snap:=saas_control.private_operations(tid,pid);
  if not coalesce(
    snap is not null and confirm->'verified'='true'::jsonb and confirm->>'propertySlug'=snap->>'slug'
    and snap->'privateClient'='false'::jsonb and snap->'ownerVerified'='true'::jsonb
    and ops->'settings'=snap->'settings'
    and exists(select from saas_control.tenant_lifecycle where tenant_id=tid and property_id=pid and state='approved_for_test')
    and saas_control.private_demo_eligible(tid,pid,snap->>'slug')
    and saas_control.subscription_projection(tid)->>'status' in ('trialing','complimentary')
    and saas_control.readiness(tid)->'configurationReady'='true'::jsonb
    and (snap->'rooms'='false'::jsonb or (snap->'taxConfigured'='true'::jsonb and snap#>>'{settings,roomBooking}'='true'))
    and (snap->'food'='false'::jsonb or snap#>>'{settings,staffOrdering}'='true')
    and exists(select from saas_control.onboarding_steps where tenant_id=tid and step='payments' and values->>'mode'='offline')
    and exists(select from public.hotel_ordering_settings where tenant_id=tid and property_id=pid
      and not (customer_ordering_enabled or whatsapp_ordering_enabled or secure_online_payment_enabled or manual_upi_payment_enabled))
    and not exists(select from public.orders where tenant_id=tid and property_id=pid)
    and not exists(select from public.room_bookings where tenant_id=tid and property_id=pid)
    and not exists(select from public.guest_stays where tenant_id=tid and property_id=pid),false)
  then perform saas_control.fail('TASK8_CLIENT_REVIEW_REQUIRED'); end if;
  previous:=saas_control.save_operational_flags(sid,sv,tid,pid,ops-'client');
  update saas_control.tenant_lifecycle set private_client_at=clock_timestamp(),release_reviewed=false where tenant_id=tid and property_id=pid;
  update public.auth_sessions set revoked_at=clock_timestamp(),revoke_reason='admin_revoke'
    where principal_type='hotel_staff' and tenant_id=tid and property_id=pid and revoked_at is null;
  return previous;
end $$;
revoke all on function saas_control.private_operations(uuid,bigint),
  saas_control.save_private_operations(uuid,bigint,uuid,bigint,jsonb) from public,anon,authenticated,service_role,app_tenant_runtime;

-- Replace narrowly, retaining installed permission checks, OIDs, audit and proof consumption.
do $patch$
declare def text; part text; replacement text;
begin
  def:=pg_get_functiondef('saas_control.owner_recovery(text,boolean)'::regprocedure);
  part:='set recovery_digest=null,recovery_until=null,recovery_owner=null';
  if position(part in def)=0 then raise exception 'Unexpected owner recovery function'; end if;
  execute replace(def,part,part||',verified_owner_id=recovery_owner');

  def:=pg_get_functiondef('saas_control.can_use(uuid,bigint,uuid,bigint,text,text)'::regprocedure);
  part:=$old$if operation='security' then$old$;
  replacement:=$new$if l.recovery_owner=staff then
    return jsonb_build_object('allowed',false,'managed',true,'reason','owner_setup_pending');
  end if;
  if operation='security' then$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected session gate'; end if;
  execute replace(def,part,replacement);

  def:=pg_get_functiondef('saas_control.execute(uuid,bigint,text,jsonb,text,text)'::regprocedure);
  part:=$old$if not read_operation then before_data:=jsonb_build_object('state',l.state,'revision',l.revision); end if;$old$;
  replacement:=$new$if l.private_client_at is not null and (
      operation in ('payments.record','invoices.create','invoices.credit','domains.verify','onboarding.save','owner.assign')
      or (operation='subscriptions.change' and payload->>'mode'='paid')
      or (operation='lifecycle.transition' and (payload->>'state' not in ('approved_for_test','suspended','archived')
          or payload#>>'{release,action}'='publish'))
    ) then perform saas_control.fail('TASK8_CLIENT_RESTRICTED'); end if;
    if not read_operation then before_data:=jsonb_build_object('state',l.state,'revision',l.revision); end if;$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected lifecycle gate'; end if;
  def:=replace(def,part,replacement);
  part:=$old$'operations',payload#>'{operations,settings}'$old$;
  if position(part in def)=0 then raise exception 'Missing audit result'; end if;
  execute replace(def,part,part||$new$,'privateClient',saas_control.private_operations(tid,pid)->'privateClient'$new$);

  def:=pg_get_functiondef('saas_control.tenant_projection(saas_control.tenant_lifecycle)'::regprocedure);
  part:=$old$'managed',true,'state',l.state$old$;
  if position(part in def)=0 then raise exception 'Missing projection'; end if;
  execute replace(def,part,part||$new$,'privateClient',l.private_client_at is not null$new$);
end $patch$;
reset role;
revoke saas_control_owner from postgres granted by postgres restrict;
