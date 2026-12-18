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

-- Owner overrides are per managed property. Existing staff and room ceilings
-- inherit the purchased plan. New catalogue resources require opt-in.
grant select(is_archived,item_type) on public.menu_items to saas_control_owner;
grant select(tenant_id,property_id,is_archived) on public.gallery_items to saas_control_owner;
create policy owner_gallery_count on public.gallery_items for select to saas_control_owner
  using(tenant_id=nullif(current_setting('saas.tenant_id',true),'')::uuid);
set local role saas_control_owner;
alter table saas_control.tenant_lifecycle add column owner_limits jsonb not null default '{}';

create function saas_control.resource_panel(tid uuid,pid bigint) returns jsonb
language plpgsql set search_path=pg_catalog,saas_control as $$
declare l saas_control.tenant_lifecycle; contract jsonb; active boolean; food boolean; rooms_allowed boolean;
  k text; inherited boolean; eligible boolean; permitted boolean; ceiling bigint; configured bigint;
  usage jsonb; result jsonb:='{}'; applied bigint;
begin
  perform set_config('saas.tenant_id',tid::text,true);
  select * into l from saas_control.tenant_lifecycle where tenant_id=tid and property_id=pid;
  if not found then return null; end if;
  select c.snapshot, saas_control.commercial_window_allowed(s.status,s.period_ends_at,s.grace_ends_at,clock_timestamp())
    into contract,active from saas_control.subscriptions s join saas_control.contracts c
    on s.tenant_id=c.tenant_id and c.id=s.contract_id where s.tenant_id=tid;
  select (f.enable_food_module and l.business_type<>'hotel' and contract#>>'{capabilities,pos}'='true'),
    (f.enable_room_module and l.business_type<>'restaurant' and contract#>>'{capabilities,pms}'='true')
    into food,rooms_allowed from public.hotel_feature_settings f where tenant_id=tid and property_id=pid;
  select jsonb_build_object(
    'items',count(*) filter(where item_type is distinct from 'combo'),
    'combos',count(*) filter(where item_type='combo'),
    'categories',(select count(*) from public.menu_categories where tenant_id=tid and property_id=pid),
    'gallery',(select count(*) from public.gallery_items where tenant_id=tid and property_id=pid and is_archived is not true),
    'rooms',(select count(*) from public.rooms where tenant_id=tid),
    'staff',(select count(*) from public.hotel_staff_access where tenant_id=tid and is_active))
    into usage from public.menu_items where tenant_id=tid and property_id=pid and is_archived is not true;
  foreach k in array array['items','categories','combos','gallery','rooms','staff'] loop
    inherited:=k in ('rooms','staff');
    eligible:=coalesce(case k when 'rooms' then rooms_allowed when 'staff' then contract is not null
      when 'gallery' then contract#>>'{capabilities,website}'='true' else food end,false);
    ceiling:=case when inherited then coalesce((contract#>>array['limits',k])::bigint,0) else 1000000 end;
    configured:=(l.owner_limits#>>array[k,'limit'])::bigint;
    if not inherited then configured:=coalesce(configured,0); end if;
    permitted:=coalesce((l.owner_limits#>>array[k,'enabled'])::boolean,inherited);
    applied:=least(coalesce(configured,ceiling),ceiling);
    result:=result||jsonb_build_object(k,jsonb_build_object('enabled',permitted,'limit',configured,'used',usage->k,
      'eligible',eligible,'ceiling',ceiling,'effective',applied,
      'allowed',coalesce(permitted and eligible and active and l.state='approved_for_test',false)));
  end loop;
  return result;
end $$;

create function saas_control.save_owner_limits(tid uuid,pid bigint,rules jsonb) returns void
language plpgsql set search_path=pg_catalog,saas_control as $$
declare k text; entry jsonb; current_limits jsonb; policy jsonb:='{}';
begin
  perform saas_control.shape(rules,array['items','categories','combos','gallery','rooms','staff']);
  current_limits:=saas_control.resource_panel(tid,pid);
  if current_limits is null then perform saas_control.fail('TASK8_TRANSITION_DENIED'); end if;
  for k,entry in select key,value from jsonb_each(rules) loop
    perform saas_control.shape(entry,array['enabled','limit']);
    if jsonb_typeof(entry->'enabled')<>'boolean' or not (
      (k in('rooms','staff') and entry->'limit'='null'::jsonb)
      or (jsonb_typeof(entry->'limit')='number' and entry->>'limit' ~ '^[0-9]{1,7}$' and (entry->>'limit')::numeric<=1000000))
      then perform saas_control.fail('TASK8_INVALID_FIELDS'); end if;
    if (entry->>'limit')::bigint>(current_limits#>>array[k,'ceiling'])::bigint
      and entry->'limit' is distinct from current_limits#>array[k,'limit']
      then perform saas_control.fail('TASK8_RESOURCE_LIMIT_INVALID'); end if;
    if current_limits#>>array[k,'eligible']<>'true' and entry->>'enabled'='true'
      and (current_limits#>>array[k,'enabled']<>'true' or entry->'limit' is distinct from current_limits#>array[k,'limit'])
      then perform saas_control.fail('TASK8_TRANSITION_DENIED'); end if;
    if entry is distinct from (case when k in('rooms','staff') then '{"enabled":true,"limit":null}'::jsonb
        else '{"enabled":false,"limit":0}'::jsonb end) then policy:=policy||jsonb_build_object(k,entry); end if;
  end loop;
  update saas_control.tenant_lifecycle set owner_limits=policy where tenant_id=tid and property_id=pid;
end $$;

-- The runtime can see only its authenticated transaction's own counters.
-- A write locks and advances the same row as subscription, grant and quota changes.
create function saas_control.owner_resources(writing boolean) returns jsonb language plpgsql
security definer set search_path=pg_catalog,saas_control as $$
declare tid uuid:=nullif(current_setting('app.tenant_id',true),'')::uuid;
  pid bigint:=nullif(current_setting('app.property_id',true),'')::bigint;
begin
  if not exists(select from saas_control.runtime_config where enabled) then return null; end if;
  if writing then
    update saas_control.tenant_lifecycle set updated_at=updated_at where tenant_id=tid and property_id=pid;
    if not found then return null; end if;
  end if;
  return saas_control.resource_panel(tid,pid);
end $$;

-- Keep initial draft setup intact. Guard additions even when concurrent requests
-- have both observed a free slot. Inactive items still occupy a slot until removed.
create function saas_control.catalogue_quota_guard() returns trigger language plpgsql
security definer set search_path=pg_catalog,saas_control as $$
declare k text; row_limit jsonb;
begin
  if tg_table_name='menu_items' then
    if new.is_archived is true then return new; end if;
    if tg_op='UPDATE' and old.is_archived is not true and old.item_type is not distinct from new.item_type then return new; end if;
    k:=case when new.item_type='combo' then 'combos' else 'items' end;
  elsif tg_table_name='gallery_items' then
    if new.is_archived is true then return new; end if;
    if tg_op='UPDATE' and old.is_archived is not true then return new; end if;
    k:='gallery';
  else k:='categories'; end if;
  update saas_control.tenant_lifecycle set updated_at=updated_at
    where tenant_id=new.tenant_id and property_id=new.property_id and state='approved_for_test';
  if not found then return new; end if;
  row_limit:=saas_control.resource_panel(new.tenant_id,new.property_id)->k;
  if row_limit->>'allowed' is distinct from 'true' then perform saas_control.fail('TASK8_OWNER_RESOURCE_DISABLED'); end if;
  if (row_limit->>'used')::bigint >= (row_limit->>'effective')::bigint then perform saas_control.fail('TASK8_RESOURCE_LIMIT_REACHED'); end if;
  return new;
end $$;
revoke all on function saas_control.resource_panel(uuid,bigint),saas_control.save_owner_limits(uuid,bigint,jsonb),
 saas_control.owner_resources(boolean),saas_control.catalogue_quota_guard() from public;
grant execute on function saas_control.owner_resources(boolean) to app_tenant_runtime;
grant execute on function saas_control.catalogue_quota_guard() to postgres;
reset role;
create trigger task8_owner_capacity before insert or update of item_type,is_archived on public.menu_items
  for each row execute function saas_control.catalogue_quota_guard();
create trigger task8_owner_capacity before insert or update of is_archived on public.gallery_items
  for each row execute function saas_control.catalogue_quota_guard();
create trigger task8_owner_capacity before insert on public.menu_categories
  for each row execute function saas_control.catalogue_quota_guard();
set local role saas_control_owner;
revoke execute on function saas_control.catalogue_quota_guard() from postgres;
do $patch$
declare def text:=pg_get_functiondef('saas_control.execute(uuid,bigint,text,jsonb,text,text)'::regprocedure);
  part text; replacement text;
begin
  part:=$old$'release',saas_control.release_details(tid,pid),$old$;
  replacement:=$new$'release',saas_control.release_details(tid,pid),'resources',saas_control.resource_panel(tid,pid),$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  part:=$old$'reviewed',l.release_reviewed);$old$;
  replacement:=$new$'reviewed',l.release_reviewed);
      if payload#>>'{release,action}'='permissions' then
        before_data:=before_data||jsonb_build_object('ownerLimits',l.owner_limits);
      end if;$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  part:=$old$'releaseAction',payload#>>'{release,action}',$old$;
  replacement:=$new$'releaseAction',payload#>>'{release,action}','ownerLimits',payload#>'{release,rules}',$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  execute def;
end
$patch$;
do $patch$
declare def text:=pg_get_functiondef('saas_control.change_release(uuid,bigint,uuid,bigint,jsonb)'::regprocedure);
  part text; replacement text;
begin
  part:=$old$array['site','allow']);$old$;
  replacement:=$new$array['site','allow','rules']);$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  part:=$old$or (change ? 'site')<>(act='website')$old$;
  replacement:=$new$or (change ? 'rules')<>(act='permissions') or (change ? 'site')<>(act='website')$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  part:=$old$  snap:=saas_control.release_details(tid,pid);$old$;
  replacement:=$new$  if act='permissions' then
    perform saas_control.save_owner_limits(tid,pid,change->'rules');
    return;
  end if;
  snap:=saas_control.release_details(tid,pid);$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  execute def;
end
$patch$;
do $patch$
declare def text:=pg_get_functiondef('saas_control.resource_quota_guard()'::regprocedure);
  part text; replacement text;
begin
  part:=$old$if resource='staff' then select count(*) into used$old$;
  replacement:=$new$if resource in ('staff','rooms') and l.state='approved_for_test' then
    if coalesce((l.owner_limits#>>array[resource,'enabled'])::boolean,true) is false then
      perform saas_control.fail('TASK8_OWNER_RESOURCE_DISABLED');
    end if;
    maximum:=least(maximum,(l.owner_limits#>>array[resource,'limit'])::bigint);
  end if;
  if resource='staff' then select count(*) into used$new$;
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
