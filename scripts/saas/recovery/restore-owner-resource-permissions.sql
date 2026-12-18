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

drop trigger task8_owner_capacity on public.menu_items;
drop trigger task8_owner_capacity on public.gallery_items;
drop trigger task8_owner_capacity on public.menu_categories;
set local role saas_control_owner;
do $patch$
declare def text:=pg_get_functiondef('saas_control.execute(uuid,bigint,text,jsonb,text,text)'::regprocedure);
  part text; replacement text;
begin
  part:=$old$'release',saas_control.release_details(tid,pid),'resources',saas_control.resource_panel(tid,pid),$old$;
  replacement:=$new$'release',saas_control.release_details(tid,pid),$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  part:=$old$'reviewed',l.release_reviewed);
      if payload#>>'{release,action}'='permissions' then
        before_data:=before_data||jsonb_build_object('ownerLimits',l.owner_limits);
      end if;$old$;
  replacement:=$new$'reviewed',l.release_reviewed);$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  part:=$old$'releaseAction',payload#>>'{release,action}','ownerLimits',payload#>'{release,rules}',$old$;
  replacement:=$new$'releaseAction',payload#>>'{release,action}',$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  execute def;
end
$patch$;
do $patch$
declare def text:=pg_get_functiondef('saas_control.change_release(uuid,bigint,uuid,bigint,jsonb)'::regprocedure);
  part text; replacement text;
begin
  part:=$old$array['site','allow','rules']);$old$;
  replacement:=$new$array['site','allow']);$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  part:=$old$or (change ? 'rules')<>(act='permissions') or (change ? 'site')<>(act='website')$old$;
  replacement:=$new$or (change ? 'site')<>(act='website')$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  part:=$old$  if act='permissions' then
    perform saas_control.save_owner_limits(tid,pid,change->'rules');
    return;
  end if;
  snap:=saas_control.release_details(tid,pid);$old$;
  replacement:=$new$  snap:=saas_control.release_details(tid,pid);$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  execute def;
end
$patch$;
do $patch$
declare def text:=pg_get_functiondef('saas_control.resource_quota_guard()'::regprocedure);
  part text; replacement text;
begin
  part:=$old$if resource in ('staff','rooms') and l.state='approved_for_test' then
    if coalesce((l.owner_limits#>>array[resource,'enabled'])::boolean,true) is false then
      perform saas_control.fail('TASK8_OWNER_RESOURCE_DISABLED');
    end if;
    maximum:=least(maximum,(l.owner_limits#>>array[resource,'limit'])::bigint);
  end if;
  if resource='staff' then select count(*) into used$old$;
  replacement:=$new$if resource='staff' then select count(*) into used$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  execute def;
end
$patch$;
drop function saas_control.owner_resources(boolean),saas_control.catalogue_quota_guard(),
 saas_control.save_owner_limits(uuid,bigint,jsonb),saas_control.resource_panel(uuid,bigint);
alter table saas_control.tenant_lifecycle drop column owner_limits;
reset role;
drop policy owner_gallery_count on public.gallery_items;
revoke select(tenant_id,property_id,is_archived) on public.gallery_items from saas_control_owner;
revoke select(is_archived,item_type) on public.menu_items from saas_control_owner;
revoke saas_control_owner from postgres granted by postgres restrict;
do $end$
begin
  if exists(select from pg_auth_members where roleid='saas_control_owner'::regrole
      and (inherit_option or set_option or grantor=current_user::regrole))
    then raise exception 'Unexpected residual control plane grants'; end if;
end
$end$;
