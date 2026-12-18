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

set local role saas_control_owner;
-- A single private restore point, bound to the exact homepage saved. No guest data.
alter table saas_control.tenant_lifecycle add column previous_homepage jsonb;
create function saas_control.site_fields() returns text[] language sql immutable set search_path=pg_catalog as $$
 select array['typography.preset','layout.containerPreset','buttons.preset','radius.base','radius.small','loadingScreen.logoPrimaryText','loadingScreen.logoSecondaryText','loadingScreen.tagline','loadingScreen.backgroundColor','loadingScreen.accentColor','loadingScreen.textColor','aiAssistant.enabled','aiAssistant.title','aiAssistant.intro','aiAssistant.tone','aiAssistant.examplePrompt','content.navLabels.about','content.navLabels.menu','content.navLabels.rooms','content.navLabels.gallery','content.navLabels.events','content.navLabels.testimonials','content.navLabels.contact','content.navLabels.reservation','content.menuCategories.starters','content.menuCategories.mains','content.menuCategories.desserts','content.menuCategories.drinks','content.menuSection.eyebrow','content.menuSection.title','content.menuSection.subtitle','content.menuSection.fullEyebrow','content.menuSection.fullTitle','content.menuSection.fullSubtitle','content.menuSection.viewFullMenu','content.ctaLabels.heroPrimary','content.ctaLabels.heroReservation','content.ctaLabels.aboutReservation','content.ctaLabels.cartButton','content.ctaLabels.menuScrollHint','content.ctaLabels.loadMore','content.ctaLabels.loadMoreHint','content.footerLabels.exploreHeading','content.footerLabels.about','content.footerLabels.menu','content.footerLabels.gallery','content.footerLabels.events','content.footerLabels.reviews','content.footerLabels.reservationsHeading','content.footerLabels.bookTable','content.footerLabels.privateDining','content.footerLabels.contact','content.footerLabels.openingHoursHeading','content.footerLabels.findUsHeading','content.footerLabels.copyrightSuffix']::text[]
$$;
revoke all on function saas_control.site_fields() from public;
do $patch$
declare def text:=pg_get_functiondef('saas_control.release_details(uuid,bigint)'::regprocedure);
  part text; replacement text;
begin
  part:=$old$'ownerPromotions',l.owner_promotions,'reviewed',l.release_reviewed,$old$;
  replacement:=$new$'ownerPromotions',l.owner_promotions,'reviewed',l.release_reviewed,
    'canRestore',l.previous_homepage is not null,
    'options',(select coalesce(jsonb_object_agg(k,p.theme#>string_to_array(k,'.')),'{}'::jsonb)
      from unnest(saas_control.site_fields()) k where p.theme#>string_to_array(k,'.') is not null),$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  execute def;
end
$patch$;
do $patch$
declare def text:=pg_get_functiondef('saas_control.change_release(uuid,bigint,uuid,bigint,jsonb)'::regprocedure);
  part text; replacement text;
begin
  part:=$old$active boolean; order_list jsonb;$old$;
  replacement:=$new$prev jsonb; updated jsonb; opts jsonb; k text; v jsonb; parts text[]; theme_data jsonb;
  active boolean; order_list jsonb;$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  part:=$old$perform saas_control.shape(site,array['colors','sections','layout','tagline','brand','headline']);$old$;
  replacement:=$new$perform saas_control.shape(site,array['colors','sections','layout','tagline','brand','headline'],array['options']);
    opts:=coalesce(site->'options','{}');
    perform saas_control.shape(opts,array[]::text[],saas_control.site_fields());$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  part:=$old$update public.hotel_profiles set
      theme=coalesce(theme,'{}')||jsonb_build_object($old$;
  replacement:=$new$select jsonb_build_array(theme,tagline,branding,hero),coalesce(theme,'{}') into strict prev,theme_data
      from public.hotel_profiles where tenant_id=tid and property_id=pid for update;
    for k,v in select key,value from jsonb_each(opts) loop
      if (k='aiAssistant.enabled' and jsonb_typeof(v)<>'boolean')
        or (k<>'aiAssistant.enabled' and (jsonb_typeof(v)<>'string' or length(opts->>k)>320 or (opts->>k)~'[<>[:cntrl:]]'))
        or (k like '%Color' and (opts->>k) !~ '^#[A-Fa-f0-9]{6}$')
        or (k like 'radius.%' and (opts->>k) !~ '^[0-9]{1,2}px$')
        or (k='typography.preset' and opts->>k not in ('default','system'))
        or (k='buttons.preset' and opts->>k not in ('default','solid','crisp'))
        or (k='layout.containerPreset' and opts->>k not in ('default','compact','wide'))
        or (k='aiAssistant.tone' and opts->>k not in ('default','friendly','formal'))
        then perform saas_control.fail('TASK8_INVALID_FIELDS'); end if;
      parts:=string_to_array(k,'.');
      for i in 1..cardinality(parts)-1 loop
        if jsonb_typeof(theme_data#>parts[1:i]) is distinct from 'object' then
          theme_data:=jsonb_set(theme_data,parts[1:i],'{}'::jsonb);
        end if;
      end loop;
      theme_data:=jsonb_set(theme_data,parts,v);
    end loop;
    update public.hotel_profiles set
      theme=theme_data||jsonb_build_object($new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  part:=$old$where tenant_id=tid and property_id=pid;
    if not found then perform saas_control.fail('TASK8_PROPERTY_SETUP_REQUIRED'); end if;
    update saas_control.tenant_lifecycle set release_reviewed=false where tenant_id=tid and not active;$old$;
  replacement:=$new$where tenant_id=tid and property_id=pid returning jsonb_build_array(theme,tagline,branding,hero) into updated;
    if not found then perform saas_control.fail('TASK8_PROPERTY_SETUP_REQUIRED'); end if;
    if prev is distinct from updated then
      update saas_control.tenant_lifecycle set release_reviewed=active and release_reviewed,
        previous_homepage=jsonb_build_object('saved',prev,'current',saas_control.digest(updated))
        where tenant_id=tid;
    end if;
  elsif act='restore' then
    select previous_homepage into prev from saas_control.tenant_lifecycle where tenant_id=tid and property_id=pid;
    select jsonb_build_array(theme,tagline,branding,hero) into strict updated from public.hotel_profiles
      where tenant_id=tid and property_id=pid for update;
    if prev is null or prev->>'current' is distinct from saas_control.digest(updated)
      then perform saas_control.fail('TASK8_SETTINGS_CONFLICT'); end if;
    update public.hotel_profiles set
      theme=nullif(prev#>'{saved,0}','null'::jsonb),tagline=prev#>>'{saved,1}',
      branding=nullif(prev#>'{saved,2}','null'::jsonb),hero=nullif(prev#>'{saved,3}','null'::jsonb),updated_at=clock_timestamp()
      where tenant_id=tid and property_id=pid;
    update saas_control.tenant_lifecycle set previous_homepage=null,release_reviewed=active and release_reviewed where tenant_id=tid;$new$;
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
