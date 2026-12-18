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

-- The database production_activation CHECK stays in force. No automatic publication.
grant select(theme,tagline,hero,branding),update(theme,tagline,hero,branding,updated_at)
  on public.hotel_profiles to saas_control_owner;
grant update(is_active) on public.hotels to saas_control_owner;
grant update(revoked_at,revoke_reason) on public.auth_sessions to saas_control_owner;
create policy release_session_read on public.auth_sessions for select to saas_control_owner
  using(principal_type='hotel_staff' and tenant_id=nullif(current_setting('saas.tenant_id',true),'')::uuid);
create policy release_session_close on public.auth_sessions for update to saas_control_owner
  using(principal_type='hotel_staff' and tenant_id=nullif(current_setting('saas.tenant_id',true),'')::uuid and revoked_at is null)
  with check(principal_type='hotel_staff' and tenant_id=nullif(current_setting('saas.tenant_id',true),'')::uuid and revoked_at is not null);
set local role saas_control_owner;
alter table saas_control.tenant_lifecycle
  add column owner_promotions boolean not null default false,
  add column release_reviewed boolean not null default false;

-- Runtime gets a boolean for its own transaction scope only. No editable public grant.
create function saas_control.promotion_access() returns boolean language sql
  security definer set search_path=pg_catalog,saas_control as $$
  select exists(select from saas_control.tenant_lifecycle l
    join saas_control.subscriptions s on s.tenant_id=l.tenant_id
    join saas_control.contracts c on c.id=s.contract_id and c.tenant_id=s.tenant_id
    where l.tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
      and l.property_id=nullif(current_setting('app.property_id',true),'')::bigint
      and l.owner_promotions and l.state='approved_for_test'
      and c.snapshot#>>'{capabilities,website}'='true'
      and saas_control.commercial_window_allowed(s.status,s.period_ends_at,s.grace_ends_at,clock_timestamp())
      and exists(select from saas_control.runtime_config where enabled))
$$;
revoke all on function saas_control.promotion_access() from public;
grant execute on function saas_control.promotion_access() to app_tenant_runtime;

create function saas_control.release_details(tid uuid,pid bigint)
returns jsonb language sql stable set search_path=pg_catalog,saas_control as $$
  select jsonb_build_object(
    'ownerPromotions',l.owner_promotions,'reviewed',l.release_reviewed,
    'publicEnabled',coalesce((select enabled and production_activation from saas_control.runtime_config where singleton),false),
    'website',coalesce(c.snapshot#>>'{capabilities,website}'='true',false),
    'rooms',l.business_type<>'restaurant' and coalesce(c.snapshot#>>'{capabilities,pms}'='true',false),
    'food',l.business_type<>'hotel' and coalesce(c.snapshot#>>'{capabilities,pos}'='true',false),
    'profileExists',p.property_id is not null,
    'colors',p.theme->'colors','sections',p.theme->'sections','layout',p.theme#>>'{hero,layoutVariant}',
    'tagline',p.tagline,'brand',p.branding->>'logoTextPrimary','headline',p.hero->>'titleLine1')
  from saas_control.tenant_lifecycle l
  left join saas_control.subscriptions s on s.tenant_id=l.tenant_id
  left join saas_control.contracts c on c.id=s.contract_id and c.tenant_id=l.tenant_id
  left join public.hotel_profiles p on p.tenant_id=tid and p.property_id=pid
  where l.tenant_id=tid and l.property_id=pid
$$;

create function saas_control.change_release(sid uuid,sv bigint,tid uuid,pid bigint,change jsonb)
returns void language plpgsql set search_path=pg_catalog,saas_control as $$
declare
  act text:=change->>'action'; snap jsonb; site jsonb; sections jsonb; colors jsonb;
  active boolean; order_list jsonb; keys text[]:=array['about','menu','rooms','reservation','events','gallery','testimonials','contact'];
begin
  perform saas_control.authorize(sid,sv,'onboarding.save',tid);
  perform saas_control.shape(change,array['action','propertyId'],array['site','allow']);
  if change->>'propertyId' is distinct from pid::text or act is null
    or (change ? 'site')<>(act='website') or (change ? 'allow')<>(act='promotions')
    then perform saas_control.fail('TASK8_INVALID_FIELDS'); end if;
  select is_active into strict active from public.hotels where tenant_id=tid and id=pid for update;
  snap:=saas_control.release_details(tid,pid);
  if act='withdraw' then
    update public.hotels set is_active=false where id=pid and tenant_id=tid and is_active;
    update saas_control.tenant_lifecycle set release_reviewed=false where tenant_id=tid;
    return;
  end if;
  if act='promotions' and change->'allow'='false'::jsonb then
    update saas_control.tenant_lifecycle set owner_promotions=false where tenant_id=tid;
    return;
  end if;
  if snap->>'website' is distinct from 'true' or snap->>'profileExists' is distinct from 'true'
    or saas_control.readiness(tid)->>'configurationReady' is distinct from 'true'
    then perform saas_control.fail('TASK8_READINESS_REQUIRED'); end if;
  if act='promotions' and change->'allow'='true'::jsonb then
    update saas_control.tenant_lifecycle set owner_promotions=true where tenant_id=tid;
  elsif act='website' then
    site:=change->'site';
    perform saas_control.shape(site,array['colors','sections','layout','tagline','brand','headline']);
    colors:=site->'colors'; sections:=site->'sections'; order_list:=sections->'order';
    perform saas_control.shape(sections,keys||array['order']);
    if jsonb_typeof(colors) is distinct from 'object' or jsonb_typeof(order_list) is distinct from 'array'
      or jsonb_array_length(order_list)<>cardinality(keys) or not (order_list ?& keys)
      or exists(select from jsonb_each(sections-'order') x where jsonb_typeof(x.value)<>'boolean')
      or exists(select from jsonb_each(colors) x where x.key not in ('primary','primaryLight','primaryDark','background','backgroundAlt','text','textMuted')
        or jsonb_typeof(x.value)<>'string' or (colors->>x.key) !~ '^#[A-Fa-f0-9]{6}$')
      or coalesce(site->>'layout','') not in ('default','split','stacked')
      or exists(select from jsonb_each(site) x where x.key in('tagline','brand','headline')
        and (jsonb_typeof(x.value)<>'string' or length(site->>x.key)>160 or (site->>x.key)~'[<>[:cntrl:]]'))
      or (snap->>'rooms'<>'true' and sections->>'rooms'='true')
      or (snap->>'food'<>'true' and (sections->>'menu'='true' or sections->>'reservation'='true'))
      then perform saas_control.fail('TASK8_INVALID_FIELDS'); end if;
    update public.hotel_profiles set
      theme=coalesce(theme,'{}')||jsonb_build_object(
        'sections',coalesce(theme->'sections','{}')||sections,
        'colors',coalesce(theme->'colors','{}')||colors,
        'hero',coalesce(theme->'hero','{}')||jsonb_build_object('layoutVariant',site->>'layout')),
      tagline=site->>'tagline',branding=coalesce(branding,'{}')||jsonb_build_object('logoTextPrimary',site->>'brand'),
      hero=coalesce(hero,'{}')||jsonb_build_object('titleLine1',site->>'headline'),updated_at=clock_timestamp()
      where tenant_id=tid and property_id=pid;
    if not found then perform saas_control.fail('TASK8_PROPERTY_SETUP_REQUIRED'); end if;
    update saas_control.tenant_lifecycle set release_reviewed=false where tenant_id=tid and not active;
  elsif act='review' and not active then
    update saas_control.tenant_lifecycle set release_reviewed=true where tenant_id=tid;
  elsif act='publish' and not active and snap->>'reviewed'='true' then
    if snap->>'publicEnabled' is distinct from 'true' then perform saas_control.fail('TASK8_PRODUCTION_ACTIVATION_FORBIDDEN'); end if;
    update public.hotels set is_active=true where id=pid and tenant_id=tid and is_active is false;
    if not found then perform saas_control.fail('TASK8_TRANSITION_DENIED'); end if;
  else perform saas_control.fail('TASK8_TRANSITION_DENIED'); end if;
end $$;
revoke all on function saas_control.release_details(uuid,bigint),
  saas_control.change_release(uuid,bigint,uuid,bigint,jsonb) from public;

do $patch$
declare def text:=pg_get_functiondef('saas_control.execute(uuid,bigint,text,jsonb,text,text)'::regprocedure);
  part text; replacement text;
begin
  part:=$old$'operations',saas_control.private_operations(tid,pid),$old$;
  replacement:=$new$'operations',saas_control.private_operations(tid,pid),'release',saas_control.release_details(tid,pid),$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  part:=$old$array['tenantId','revision','state','reason'],array['operations']$old$;
  replacement:=$new$array['tenantId','revision','state','reason'],array['operations','release']$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  part:=$old$if l.state=target_state and payload ? 'operations' then$old$;
  replacement:=$new$if payload ? 'release' then
      if payload ? 'operations' or l.state is distinct from 'approved_for_test'
        or target_state is distinct from l.state or tid is null or pid is null or coalesce(length(btrim(reason)),0)<8
        then perform saas_control.fail('TASK8_TRANSITION_DENIED'); end if;
      before_data:=before_data||jsonb_build_object('ownerPromotions',l.owner_promotions,'reviewed',l.release_reviewed);
      perform saas_control.change_release(session_uuid,session_version,tid,pid,payload->'release');
    end if;
    if l.state=target_state and (payload ? 'operations' or payload ? 'release') then$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  part:=$old$update saas_control.tenant_lifecycle set state=target_state,revision=revision+1$old$;
  replacement:=$new$if l.state='approved_for_test' and target_state is distinct from l.state then
        update public.hotels set is_active=false where tenant_id=tid and id=pid and is_active;
        update public.auth_sessions set revoked_at=clock_timestamp(),revoke_reason='admin_revoke'
          where tenant_id=tid and property_id=pid and principal_type='hotel_staff' and revoked_at is null;
      end if;
      update saas_control.tenant_lifecycle set release_reviewed=false,state=target_state,revision=revision+1$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  part:=$old$after_data:=result||jsonb_build_object('reason',reason);$old$;
  replacement:=$new$result:=result||jsonb_build_object('propertySlug',(select slug from public.hotels where id=pid and tenant_id=tid),
      'isPubliclyActive',(select is_active from public.hotels where id=pid and tenant_id=tid));
    if payload ? 'release' then
      result:=result||jsonb_build_object('releaseAction',payload#>>'{release,action}',
        'ownerPromotions',(select owner_promotions from saas_control.tenant_lifecycle where tenant_id=tid));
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
