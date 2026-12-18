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

-- Keep the existing six quotas. Older clients that omit settings retain current grants.
grant select(created_at,last_seen_at) on public.auth_sessions to saas_control_owner;
set local role saas_control_owner;
alter table saas_control.tenant_lifecycle
  add column recovery_digest text,
  add column recovery_until timestamptz,
  add column recovery_owner bigint;
create unique index owner_pending_recovery on saas_control.tenant_lifecycle(recovery_digest)
  where recovery_digest is not null;

create function saas_control.settings_policy(limits jsonb) returns jsonb
language sql immutable set search_path=pg_catalog as $$
  select '{"profile":false,"hours":false,"hotel":false,"restaurant":false,"website":false,"billing":true,"advance":true}'::jsonb
    || coalesce(limits->'settings','{}')
$$;

alter function saas_control.save_owner_limits(uuid,bigint,jsonb) rename to save_resource_limits;
create function saas_control.save_owner_limits(tid uuid,pid bigint,rules jsonb) returns void
language plpgsql set search_path=pg_catalog,saas_control as $$
declare prefs jsonb;
begin
  select coalesce(rules->'settings',owner_limits->'settings') into prefs
    from saas_control.tenant_lifecycle where tenant_id=tid and property_id=pid for update;
  if prefs is not null then
    perform saas_control.shape(prefs,array['profile','hours','hotel','restaurant','website','billing','advance']);
    if exists(select from jsonb_each(prefs) where jsonb_typeof(value)<>'boolean')
      then perform saas_control.fail('TASK8_INVALID_FIELDS'); end if;
  end if;
  perform saas_control.save_resource_limits(tid,pid,rules-'settings');
  if prefs is not null then
    update saas_control.tenant_lifecycle set owner_limits=owner_limits||jsonb_build_object('settings',prefs)
      where tenant_id=tid and property_id=pid;
  end if;
end $$;

do $patch$
declare def text:=pg_get_functiondef('saas_control.release_details(uuid,bigint)'::regprocedure);
  part text:=$old$'ownerPromotions',l.owner_promotions$old$;
begin
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected release revision'; end if;
  execute replace(def,part,$new$'settings',saas_control.settings_policy(l.owner_limits),'ownerPromotions',l.owner_promotions$new$);
end $patch$;

-- Called only inside a tenant transaction. Serialize permission changes with owner writes.
create function saas_control.owner_settings(sid uuid,sv bigint,actor bigint,writing boolean) returns jsonb
language plpgsql security definer set search_path=pg_catalog,saas_control as $$
declare tid uuid:=nullif(current_setting('app.tenant_id',true),'')::uuid;
  pid bigint:=nullif(current_setting('app.property_id',true),'')::bigint;
  access jsonb; policy jsonb; food boolean; rooms boolean;
begin
  if writing then
    perform 1 from saas_control.tenant_lifecycle where tenant_id=tid and property_id=pid for update;
  end if;
  access:=saas_control.can_use(sid,sv,tid,pid,'continuity','configure');
  if access->>'commercialActive' is distinct from 'true' or access->>'allowed' is distinct from 'true'
    or not exists(select from public.auth_sessions s join public.hotel_staff_access a on a.id=s.staff_access_id
      where s.id=sid and a.id=actor and a.role='owner' and a.is_active and a.tenant_id=tid and a.property_id=pid)
    then return null; end if;
  select saas_control.settings_policy(l.owner_limits),
    f.enable_food_module and access#>>'{capabilities,pos}'='true',
    f.enable_room_module and access#>>'{capabilities,pms}'='true'
  into policy,food,rooms from saas_control.tenant_lifecycle l join public.hotel_feature_settings f using(tenant_id,property_id)
    where tenant_id=tid and property_id=pid and l.state='approved_for_test';
  return policy||jsonb_build_object('food',food,'rooms',rooms,
    'restaurant',food and (policy->>'restaurant')::boolean,
    'hotel',rooms and (policy->>'hotel')::boolean,
    'advance',rooms and (policy->>'advance')::boolean,
    'website',access#>>'{capabilities,website}'='true' and (policy->>'website')::boolean);
end $$;

-- No network data, token hashes or refresh family IDs leave this function.
create function saas_control.owner_sessions(sid uuid,sv bigint,actor bigint,action text,target uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog,saas_control as $$
declare tid uuid:=nullif(current_setting('app.tenant_id',true),'')::uuid;
  pid bigint:=nullif(current_setting('app.property_id',true),'')::bigint;
  result jsonb;
begin
  if action in ('pin','all') then
    perform 1 from saas_control.tenant_lifecycle where tenant_id=tid and property_id=pid for update;
  end if;
  perform saas_control.can_use(sid,sv,tid,pid,'continuity','security');
  if not exists(select from public.auth_sessions s join public.hotel_staff_access a on a.id=s.staff_access_id
    where s.id=sid and a.id=actor and a.role='owner' and a.tenant_id=tid and a.property_id=pid and a.is_active)
    then perform saas_control.fail('TASK8_OWNER_SCOPE_INVALID'); end if;
  if action='pin' then
    update saas_control.tenant_lifecycle set recovery_digest=null,recovery_until=null,recovery_owner=null
      where tenant_id=tid and property_id=pid;
    return 'true'::jsonb;
  elsif action in ('revoke','all') then
    update public.auth_sessions set revoked_at=clock_timestamp(),
      revoke_reason=case when action='all' then 'logout_all' else 'security_change' end
      where principal_type='hotel_staff' and tenant_id=tid and property_id=pid and staff_access_id=actor
        and revoked_at is null and (action='all' or (id=target and target<>sid));
    if not found then return 'false'::jsonb; end if;
    return 'true'::jsonb;
  elsif action='list' then
    with recent as (
      select id,created_at,last_seen_at,revoked_at is null and refresh_expires_at>now() as active,
        row_number() over(order by created_at desc) as n
      from public.auth_sessions where principal_type='hotel_staff' and tenant_id=tid and property_id=pid and staff_access_id=actor
    )
    select jsonb_agg(jsonb_build_object('current',id=sid,'id',case when active then id end,
      'started',created_at,'lastSeen',last_seen_at,'active',active) order by created_at desc)
      into result from recent where active or n<=15;
    return coalesce(result,'[]');
  end if;
  perform saas_control.fail('TASK8_INVALID_FIELDS');
end $$;

-- The administrator verifies identity outside the app and reauthenticates.
-- Bind the proof to this property and the digest, never the bearer code.
create function saas_control.issue_owner_recovery(sid uuid,sv bigint,tid uuid,pid bigint,digest text,proof text)
returns jsonb language plpgsql security definer set search_path=pg_catalog,saas_control as $$
declare actor bigint; owner_id bigint; expiry timestamptz; body jsonb;
begin
  actor:=saas_control.authorize(sid,sv,'owner.assign',tid);
  perform saas_control.authorize(sid,sv,'owner.register',tid);
  if digest is null or digest !~ '^[0-9a-f]{64}$' then perform saas_control.fail('TASK8_INVALID_FIELDS'); end if;
  body:=jsonb_build_object('tenantId',tid,'propertyId',pid::text,'recoveryDigest',digest);
  perform saas_control.consume_stepup(sid,sv,'owner.assign',body,proof);
  perform 1 from saas_control.tenant_lifecycle where tenant_id=tid and property_id=pid and state='approved_for_test' for update;
  if not found then perform saas_control.fail('TASK8_OWNER_SCOPE_INVALID'); end if;
  select min(id) into owner_id from public.hotel_staff_access where tenant_id=tid and property_id=pid and role='owner' and is_active having count(*)=1;
  if owner_id is null then perform saas_control.fail('TASK8_OWNER_SCOPE_INVALID'); end if;
  expiry:=clock_timestamp()+interval '10 minutes';
  update saas_control.tenant_lifecycle set recovery_digest=digest,recovery_owner=owner_id,recovery_until=expiry
    where tenant_id=tid and property_id=pid;
  update public.auth_sessions set revoked_at=clock_timestamp(),revoke_reason='admin_revoke'
    where principal_type='hotel_staff' and staff_access_id=owner_id and tenant_id=tid and property_id=pid and revoked_at is null;
  insert into saas_control.audit_events(actor_id,tenant_id,operation,after_evidence,request_digest)
    values(actor,tid,'owner.recovery',jsonb_build_object('ownerId',owner_id::text,'propertyId',pid::text,
      'identityChecked',true,'expiresAt',expiry),saas_control.digest(body));
  return jsonb_build_object('expiresAt',expiry);
end $$;

-- First resolve an opaque random capability without a public account lookup.
-- Consume only inside the same transaction as the verified owner's bcrypt update.
create function saas_control.owner_recovery(code_digest text,consume boolean)
returns jsonb language plpgsql security definer set search_path=pg_catalog,saas_control as $$
declare scope jsonb;
begin
  if not exists(select from saas_control.runtime_config where enabled) then return null; end if;
  if consume then
    update saas_control.tenant_lifecycle set recovery_digest=null,recovery_until=null,recovery_owner=null
      where recovery_digest=code_digest and recovery_until>clock_timestamp() and state='approved_for_test'
      and tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
      and property_id=nullif(current_setting('app.property_id',true),'')::bigint;
    return to_jsonb(found);
  end if;
  select jsonb_build_object('tenantId',tenant_id,'propertyId',property_id::text,'actor',recovery_owner::text)
    into scope from saas_control.tenant_lifecycle
    where recovery_digest=code_digest and recovery_until>clock_timestamp() and state='approved_for_test';
  return scope;
end $$;
revoke all on function saas_control.issue_owner_recovery(uuid,bigint,uuid,bigint,text,text),
  saas_control.owner_recovery(text,boolean),saas_control.owner_sessions(uuid,bigint,bigint,text,uuid),
  saas_control.owner_settings(uuid,bigint,bigint,boolean),saas_control.settings_policy(jsonb),
  saas_control.save_owner_limits(uuid,bigint,jsonb) from public;
grant execute on function saas_control.issue_owner_recovery(uuid,bigint,uuid,bigint,text,text),
  saas_control.owner_recovery(text,boolean),saas_control.owner_sessions(uuid,bigint,bigint,text,uuid),
  saas_control.owner_settings(uuid,bigint,bigint,boolean) to app_tenant_runtime;
reset role;
revoke saas_control_owner from postgres granted by postgres restrict;
