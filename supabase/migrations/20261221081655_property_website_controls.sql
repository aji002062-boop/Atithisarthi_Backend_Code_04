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

-- Only existing public presentation columns. No business data or release is backfilled.
grant select (about,events,reservation,contact_section,footer,contact,social),
  update (about,events,reservation,contact_section,footer,contact,social) on public.hotel_profiles to saas_control_owner;
set local role saas_control_owner;

create function saas_control.web_fields() returns text[] language sql immutable
set search_path=pg_catalog as $$
  select array[
    'branding.logoTextSecondary',
    'branding.logoUrl',
    'hero.titleLine2',
    'hero.titleLine3',
    'hero.backgroundImageUrl',
    'hero.backgroundImageAlt',
    'hero.stats',
    'about.eyebrow',
    'about.title',
    'about.paragraphs',
    'about.features',
    'about.primaryImageUrl',
    'about.primaryImageAlt',
    'about.secondaryImageUrl',
    'about.secondaryImageAlt',
    'events.eyebrow',
    'events.title',
    'events.subtitle',
    'events.cards',
    'reservation.eyebrow',
    'reservation.title',
    'reservation.subtitle',
    'reservation.schedule',
    'reservation.guestGroups',
    'reservation.occasions',
    'reservation.success',
    'contact_section.eyebrow',
    'contact_section.title',
    'contact_section.subtitle',
    'contact.address',
    'contact.email',
    'contact.phone',
    'location.city',
    'location.state',
    'location.mapLink',
    'location.mapEmbedUrl',
    'footer.description',
    'social.instagram',
    'social.facebook',
    'social.youtube',
    'theme.guest.galleryTitle',
    'theme.guest.galleryIntro',
    'theme.guest.reviewsTitle',
    'theme.guest.reviewsIntro',
    'theme.guest.roomsTitle',
    'theme.guest.roomsIntro',
    'theme.guest.roomsDescription',
    'theme.guest.cartTitle',
    'theme.guest.orderHint',
    'theme.guest.addressHint',
    'theme.guest.contactSuccess',
    'theme.guest.eventSuccess',
    'theme.guest.eventsQuestion',
    'theme.guest.reservationQuestion',
    'theme.guest.contactQuestion',
    'theme.guest.eventTypes',
    'theme.pages',
    'theme.seo.home.title',
    'theme.seo.home.description',
    'theme.seo.home.keywords',
    'theme.seo.home.image',
    'theme.seo.menu.title',
    'theme.seo.menu.description',
    'theme.seo.menu.keywords',
    'theme.seo.menu.image',
    'theme.seo.rooms.title',
    'theme.seo.rooms.description',
    'theme.seo.rooms.keywords',
    'theme.seo.rooms.image'
  ]::text[]
$$;

-- Keep a single private undo point. Never send the full theme, business policies or routing to the editor.
create function saas_control.web_snapshot(tid uuid,pid bigint) returns jsonb language sql stable
set search_path=pg_catalog,saas_control as $$
  select jsonb_build_object('theme',p.theme,
    'tagline',p.tagline,
    'branding',p.branding,
    'hero',p.hero,
    'about',p.about,
    'events',p.events,
    'reservation',p.reservation,
    'contact_section',p.contact_section,
    'location',p.location,
    'footer',p.footer,
    'contact',p.contact,
    'social',p.social)
    from public.hotel_profiles p where tenant_id=tid and property_id=pid
$$;
create function saas_control.web_editor(tid uuid,pid bigint) returns jsonb language plpgsql stable
set search_path=pg_catalog,saas_control as $$
declare
  doc jsonb:=saas_control.web_snapshot(tid,pid); content jsonb:='{}'; k text; v jsonb; path text[];
  legacy boolean; food boolean; rooms boolean;
begin
  if doc is null then return null; end if;
  select l.legacy_enrolled_at is not null and l.state='approved_for_test',
    l.business_type<>'hotel' and coalesce(f.enable_food_module,true),
    l.business_type<>'restaurant' and coalesce(f.enable_room_module,true)
    into strict legacy,food,rooms from saas_control.tenant_lifecycle l
    left join public.hotel_feature_settings f using(tenant_id,property_id)
    where l.tenant_id=tid and l.property_id=pid;
  foreach k in array saas_control.web_fields() loop
    path:=string_to_array(k,'.'); v:=doc#>path;
    if k in ('hero.stats','events.cards','about.paragraphs') and jsonb_typeof(v)='object' then
      v:=v->path[2];
    elsif k like 'hero.titleLine%' then v:=coalesce(v,doc#>array['hero','stats',path[2]]);
    elsif k like 'events.%' then v:=coalesce(v,doc#>array['events','cards',path[2]]);
    end if;
    if v is not null then content:=content||jsonb_build_object(k,v);end if;
  end loop;
  return jsonb_build_object('legacy',legacy,'food',food,'rooms',rooms,'etag',saas_control.digest(doc),
    'content',content,'headline',coalesce(doc#>>'{hero,titleLine1}',doc#>>'{hero,stats,titleLine1}'));
end $$;

-- Called only inside the authenticated, revision-checked lifecycle transition.
create function saas_control.patch_homepage(tid uuid,pid bigint,site jsonb,active boolean,restore boolean,
  food boolean,rooms boolean) returns void language plpgsql set search_path=pg_catalog,saas_control as $$
declare
  doc jsonb; prior jsonb; prev jsonb; k text; v jsonb; changes jsonb:='{}'; path text[]; n integer;
  keys text[]:=array['about','menu','rooms','reservation','events','gallery','testimonials','contact'];
begin
  perform 1 from public.hotel_profiles where tenant_id=tid and property_id=pid for update;
  if not found then perform saas_control.fail('TASK8_PROPERTY_SETUP_REQUIRED');end if;
  prior:=saas_control.web_snapshot(tid,pid); doc:=prior;
  if restore then
    select previous_homepage into strict prev from saas_control.tenant_lifecycle where tenant_id=tid and property_id=pid;
    if prev->>'current' is distinct from saas_control.digest(prior) or jsonb_typeof(prev->'saved') is distinct from 'object'
      then perform saas_control.fail('TASK8_SETTINGS_CONFLICT');end if;
    doc:=prev->'saved';
  else
    perform saas_control.shape(site,array['etag','content','options','sections','colors'],array['brand','headline','tagline','layout']);
    if site->>'etag' is distinct from saas_control.digest(prior) then perform saas_control.fail('TASK8_SETTINGS_CONFLICT');end if;
    perform saas_control.shape(site->'content',array[]::text[],saas_control.web_fields());
    perform saas_control.shape(site->'options',array[]::text[],saas_control.site_fields());
    perform saas_control.shape(site->'colors',array[]::text[],array['primary','primaryLight','primaryDark','background','backgroundAlt','text','textMuted']);
    perform saas_control.shape(site->'sections',array[]::text[],keys||array['order']);
    for k,v in select * from jsonb_each(site->'content') loop
      if (k in ('about.features','events.cards','hero.stats','about.paragraphs','reservation.guestGroups','reservation.occasions','theme.guest.eventTypes','theme.pages')
           and jsonb_typeof(v)<>'array')
        or (k='reservation.schedule' and (jsonb_typeof(v)<>'object' or coalesce(v->>'mode','') not in ('auto','custom')
          or coalesce(v->>'interval','') not in ('15','30','60')
          or coalesce(v->>'start','')!~'^([01][0-9]|2[0-3]):[0-5][0-9]$' or coalesce(v->>'end','')!~'^([01][0-9]|2[0-3]):[0-5][0-9]$'))
        or (k not in ('about.features','events.cards','hero.stats','about.paragraphs','reservation.guestGroups','reservation.occasions','theme.guest.eventTypes','theme.pages','reservation.schedule')
           and jsonb_typeof(v)<>'string')
        or (k like 'reservation.%' or k like 'theme.seo.menu.%') and not food
        or ((k like 'theme.seo.rooms.%' or k like 'theme.guest.rooms%') and not rooms)
        or (k in ('theme.guest.reservationQuestion','theme.guest.cartTitle','theme.guest.addressHint','theme.guest.orderHint') and not food)
        or v::text~'[<>]' or (k~'(Url$|^location.map|^social\.|\.image$)' and v<>'""'::jsonb and (v#>>'{}')!~'^https://')
        or (k='location.mapEmbedUrl' and v<>'""'::jsonb and (v#>>'{}')!~'^https://(www\.|maps\.)?google\.com/maps([/?]|$)')
        then perform saas_control.fail('TASK8_INVALID_FIELDS');end if;
    end loop;
    changes:=site->'content';
    for k,v in select * from jsonb_each(site->'options') loop
      if (k='aiAssistant.enabled' and jsonb_typeof(v)<>'boolean')
        or (k<>'aiAssistant.enabled' and (jsonb_typeof(v)<>'string' or length(v#>>'{}')>320 or (v#>>'{}')~'[<>[:cntrl:]]'))
        or (k like '%Color' and (v#>>'{}') !~ '^#[A-Fa-f0-9]{6}$')
        or (k like 'radius.%' and (v#>>'{}') !~ '^[0-9]{1,2}px$')
        or (k='typography.preset' and (v#>>'{}') not in ('default','system'))
        or (k='buttons.preset' and (v#>>'{}') not in ('default','solid','crisp'))
        or (k='layout.containerPreset' and (v#>>'{}') not in ('default','compact','wide'))
        or (k='aiAssistant.tone' and (v#>>'{}') not in ('default','friendly','formal'))
        then perform saas_control.fail('TASK8_INVALID_FIELDS'); end if;
      changes:=changes||jsonb_build_object('theme.'||k,v);
    end loop;
    for k,v in select * from jsonb_each(site->'colors') loop
      if jsonb_typeof(v)<>'string' or (v#>>'{}')!~'^#[A-Fa-f0-9]{6}$' then perform saas_control.fail('TASK8_INVALID_FIELDS');end if;
      changes:=changes||jsonb_build_object('theme.colors.'||k,v);
    end loop;
    for k,v in select * from jsonb_each(site->'sections') loop
      if k='order' then
        if jsonb_typeof(v)<>'array' or jsonb_array_length(v)<>8 or not (v ?& keys) then perform saas_control.fail('TASK8_INVALID_FIELDS');end if;
      elsif jsonb_typeof(v)<>'boolean' or (k='rooms' and not rooms) or (k in ('reservation','menu') and not food)
        then perform saas_control.fail('TASK8_INVALID_FIELDS');end if;
      changes:=changes||jsonb_build_object('theme.sections.'||k,v);
    end loop;
    foreach k in array array['headline','tagline','brand','layout'] loop
      if site ? k then
        if jsonb_typeof(site->k)<>'string' or length(site->>k)>160 or (site->>k)~'[<>[:cntrl:]]'
          or (k='layout' and site->>k not in ('default','split','stacked')) then perform saas_control.fail('TASK8_INVALID_FIELDS');end if;
        changes:=changes||jsonb_build_object(case k when 'headline' then 'hero.titleLine1' when 'brand' then 'branding.logoTextPrimary'
          when 'layout' then 'theme.hero.layoutVariant' else 'tagline' end,site->k);
      end if;
    end loop;
    for k,v in select * from jsonb_each(changes) loop
      path:=string_to_array(k,'.');
      if k in ('hero.stats','events.cards','about.paragraphs') and jsonb_typeof(doc#>path)='object' then path:=path||array[path[2]];end if;
      if k like 'hero.titleLine%' and jsonb_typeof(doc#>'{hero,stats}')='object' then
        doc:=jsonb_set(doc,array['hero','stats',path[2]],v);
      end if;
      for n in 1..cardinality(path)-1 loop
        if jsonb_typeof(doc#>path[1:n]) is distinct from 'object' then doc:=jsonb_set(doc,path[1:n],'{}');end if;
      end loop;
      doc:=jsonb_set(doc,path,v);
    end loop;
  end if;
  if doc=prior then return;end if;
  update public.hotel_profiles set
    theme=nullif(doc->'theme','null'::jsonb),
    tagline=doc->>'tagline',
    branding=nullif(doc->'branding','null'::jsonb),
    hero=nullif(doc->'hero','null'::jsonb),
    about=nullif(doc->'about','null'::jsonb),
    events=nullif(doc->'events','null'::jsonb),
    reservation=nullif(doc->'reservation','null'::jsonb),
    contact_section=nullif(doc->'contact_section','null'::jsonb),
    location=nullif(doc->'location','null'::jsonb),
    footer=nullif(doc->'footer','null'::jsonb),
    contact=nullif(doc->'contact','null'::jsonb),
    social=nullif(doc->'social','null'::jsonb),
    updated_at=clock_timestamp() where tenant_id=tid and property_id=pid;
  if not found then perform saas_control.fail('TASK8_PROPERTY_SETUP_REQUIRED'); end if;
  update saas_control.tenant_lifecycle set release_reviewed=active and release_reviewed,
    previous_homepage=case when restore then null else jsonb_build_object('saved',prior,'current',saas_control.digest(doc)) end
    where tenant_id=tid and property_id=pid;
end $$;
revoke all on function saas_control.web_snapshot(uuid,bigint),saas_control.web_fields(),saas_control.web_editor(uuid,bigint),
 saas_control.patch_homepage(uuid,bigint,jsonb,boolean,boolean,boolean,boolean) from public,anon,authenticated;

-- Assert original function fragments to avoid overwriting newer deployments.
do $patch$
declare def text; target text;
begin
  def:=replace(pg_get_functiondef('saas_control.execute'::regproc),chr(13),'');
  target:=$before$('channels','review','publish','withdraw')$before$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected execute definition';end if;
  def:=replace(def,target,$after$('channels','review','publish','withdraw','website','restore','permissions','promotions')$after$);
  execute def;
  def:=replace(pg_get_functiondef('saas_control.release_details'::regproc),chr(13),'');
  target:=$before$'settings',saas_control.settings_policy(l.owner_limits)$before$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected release_details definition';end if;
  def:=replace(def,target,$after$'editor',saas_control.web_editor(tid,pid),
    'settings',case when l.legacy_enrolled_at is not null then saas_control.settings_policy(l.owner_limits)||
      '{"billing":false,"advance":false}'::jsonb else saas_control.settings_policy(l.owner_limits) end$after$);
  execute def;
  def:=replace(pg_get_functiondef('saas_control.change_release'::regproc),chr(13),'');
  target:=$before$    perform saas_control.save_owner_limits(tid,pid,change->'rules');$before$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected change_release definition';end if;
  def:=replace(def,target,$after$    if exists(select from saas_control.tenant_lifecycle where tenant_id=tid and property_id=pid and legacy_enrolled_at is not null) then
      if change#>'{rules,rooms}' is distinct from '{"enabled":true,"limit":null}'::jsonb
        or change#>'{rules,staff}' is distinct from '{"enabled":true,"limit":null}'::jsonb
        or coalesce(change#>>'{rules,settings,billing}','false')<>'false'
        or coalesce(change#>>'{rules,settings,advance}','false')<>'false'
        then perform saas_control.fail('TASK8_CLIENT_RESTRICTED');end if;
    end if;
    perform saas_control.save_owner_limits(tid,pid,change->'rules');$after$);
  target:=$before$  if snap->>'website' is distinct from 'true' or snap->>'profileExists' is distinct from 'true'$before$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected change_release definition';end if;
  def:=replace(def,target,$after$  if snap#>>'{editor,legacy}'='true' and act in ('website','restore','promotions') then
    -- Existing guest site only. Never change the release, subscription, or authorise publication.
    if act='website' and not (change->'site' ? 'etag') then perform saas_control.fail('TASK8_SETTINGS_CONFLICT'); end if;
    snap:=snap||jsonb_build_object('food',snap#>'{editor,food}','rooms',snap#>'{editor,rooms}');
  elsif snap->>'website' is distinct from 'true' or snap->>'profileExists' is distinct from 'true'$after$);
  target:=$before$  elsif act='website' then
    site:=change->'site';$before$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected change_release definition';end if;
  def:=replace(def,target,$after$  elsif (act='website' and change->'site' ? 'etag') or (act='restore' and exists(
      select from saas_control.tenant_lifecycle where tenant_id=tid and property_id=pid and jsonb_typeof(previous_homepage->'saved')='object')) then
    perform saas_control.patch_homepage(tid,pid,change->'site',active,act='restore',
      coalesce((snap->>'food')::boolean,false),coalesce((snap->>'rooms')::boolean,false));
  elsif act='website' then
    site:=change->'site';$after$);
  execute def;
  def:=replace(pg_get_functiondef('saas_control.resource_panel'::regproc),chr(13),'');
  target:=$before$  select jsonb_build_object(
    'items',count(*)$before$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected resource_panel definition';end if;
  def:=replace(def,target,$after$  if l.legacy_enrolled_at is not null then
    active:=true;
    select l.business_type<>'hotel' and coalesce((select enable_food_module from public.hotel_feature_settings
      where tenant_id=tid and property_id=pid),true) into food;
  end if;
  select jsonb_build_object(
    'items',count(*)$after$);
  target:=$before$eligible:=coalesce(case k when 'rooms'$before$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected resource_panel definition';end if;
  def:=replace(def,target,$after$eligible:=coalesce(case when l.legacy_enrolled_at is not null then
      case when inherited then false when k='gallery' then true else food end else case k when 'rooms'$after$);
  target:=$before$else food end,false);$before$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected resource_panel definition';end if;
  def:=replace(def,target,$after$else food end end,false);$after$);
  execute def;
  def:=replace(pg_get_functiondef('saas_control.can_use'::regproc),chr(13),'');
  target:=$before$if not found or (l.legacy_enrolled_at is not null and l.property_id=property_bigint and l.state='approved_for_test') then return jsonb_build_object('allowed',true,'managed',false,'reason','unmanaged'); end if;$before$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected can_use definition';end if;
  def:=replace(def,target,$after$if not found then return jsonb_build_object('allowed',true,'managed',false,'reason','unmanaged');end if;
  if l.legacy_enrolled_at is not null and l.property_id=property_bigint and l.state='approved_for_test' then
    return jsonb_build_object('allowed',true,'managed',false,'reason','unmanaged','legacyWebsite',
      coalesce(staff=l.verified_owner_id and exists(select from saas_control.runtime_config where enabled)
        and exists(select from public.hotel_staff_access where id=staff and tenant_id=tenant_uuid
          and property_id=property_bigint and role='owner' and is_active),false));
  end if;$after$);
  execute def;
  def:=replace(pg_get_functiondef('saas_control.owner_settings'::regproc),chr(13),'');
  target:=$before$  if access->>'commercialActive' is distinct from 'true'$before$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected owner_settings definition';end if;
  def:=replace(def,target,$after$  if access->>'legacyWebsite'='true' then
    select saas_control.settings_policy(l.owner_limits),
      l.business_type<>'hotel' and coalesce(f.enable_food_module,true),
      l.business_type<>'restaurant' and coalesce(f.enable_room_module,true)
      into policy,food,rooms from saas_control.tenant_lifecycle l
      left join public.hotel_feature_settings f using(tenant_id,property_id)
      where l.tenant_id=tid and l.property_id=pid and l.verified_owner_id=actor and l.legacy_enrolled_at is not null;
    if not found or not (policy @> '{"website":true}' or policy @> '{"hours":true}' or policy @> '{"profile":true}'
      or (food and policy @> '{"restaurant":true}') or (rooms and policy @> '{"hotel":true}')) then return null;end if;
    return policy||jsonb_build_object('billing',false,'advance',false,'food',false,'rooms',false,
      'hotel',rooms and (policy->>'hotel')::boolean,'restaurant',food and (policy->>'restaurant')::boolean);
  end if;
  if access->>'commercialActive' is distinct from 'true'$after$);
  execute def;
  def:=replace(pg_get_functiondef('saas_control.promotion_access'::regproc),chr(13),'');
  target:=$before$  select exists(select from saas_control.tenant_lifecycle l$before$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected promotion_access definition';end if;
  def:=replace(def,target,$after$  select exists(select from saas_control.tenant_lifecycle l
    where l.tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
      and l.property_id=nullif(current_setting('app.property_id',true),'')::bigint
      and l.legacy_enrolled_at is not null and l.owner_promotions and l.state='approved_for_test'
      and exists(select from saas_control.runtime_config where enabled))
    or exists(select from saas_control.tenant_lifecycle l$after$);
  execute def;
end $patch$;
reset role;
revoke saas_control_owner from postgres granted by postgres restrict;
-- Recovery: revert clients first. Keep this additive schema in place. Use a verified
-- restore point for individual content changes, never roll back routing or staff records.
