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

do $$begin
  if exists(select 1 from saas_control.tenant_lifecycle l join public.hotels h on h.id=l.property_id where h.is_active or l.owner_promotions or l.release_reviewed)
    then raise exception 'Withdraw releases and revoke owner promotion grants before rollback'; end if;
end $$;
set local role saas_control_owner;
do $patch$
declare def text:=pg_get_functiondef('saas_control.execute(uuid,bigint,text,jsonb,text,text)'::regprocedure);
  part text; replacement text;
begin
  part:=$old$'operations',saas_control.private_operations(tid,pid),'release',saas_control.release_details(tid,pid),$old$;
  replacement:=$new$'operations',saas_control.private_operations(tid,pid),$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  part:=$old$array['tenantId','revision','state','reason'],array['operations','release']$old$;
  replacement:=$new$array['tenantId','revision','state','reason'],array['operations']$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  part:=$old$if payload ? 'release' then
      if payload ? 'operations' or l.state is distinct from 'approved_for_test'
        or target_state is distinct from l.state or tid is null or pid is null or coalesce(length(btrim(reason)),0)<8
        then perform saas_control.fail('TASK8_TRANSITION_DENIED'); end if;
      before_data:=before_data||jsonb_build_object('ownerPromotions',l.owner_promotions,'reviewed',l.release_reviewed);
      perform saas_control.change_release(session_uuid,session_version,tid,pid,payload->'release');
    end if;
    if l.state=target_state and (payload ? 'operations' or payload ? 'release') then$old$;
  replacement:=$new$if l.state=target_state and payload ? 'operations' then$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  part:=$old$if l.state='approved_for_test' and target_state is distinct from l.state then
        update public.hotels set is_active=false where tenant_id=tid and id=pid and is_active;
        update public.auth_sessions set revoked_at=clock_timestamp(),revoke_reason='admin_revoke'
          where tenant_id=tid and property_id=pid and principal_type='hotel_staff' and revoked_at is null;
      end if;
      update saas_control.tenant_lifecycle set release_reviewed=false,state=target_state,revision=revision+1$old$;
  replacement:=$new$update saas_control.tenant_lifecycle set state=target_state,revision=revision+1$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  part:=$old$result:=result||jsonb_build_object('propertySlug',(select slug from public.hotels where id=pid and tenant_id=tid),
      'isPubliclyActive',(select is_active from public.hotels where id=pid and tenant_id=tid));
    if payload ? 'release' then
      result:=result||jsonb_build_object('releaseAction',payload#>>'{release,action}',
        'ownerPromotions',(select owner_promotions from saas_control.tenant_lifecycle where tenant_id=tid));
    end if;
    after_data:=result||jsonb_build_object('reason',reason);$old$;
  replacement:=$new$after_data:=result||jsonb_build_object('reason',reason);$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  execute def;
end
$patch$;
drop function saas_control.change_release(uuid,bigint,uuid,bigint,jsonb),
 saas_control.release_details(uuid,bigint), saas_control.promotion_access();
alter table saas_control.tenant_lifecycle drop column release_reviewed,drop column owner_promotions;
reset role;
drop policy release_session_read on public.auth_sessions;
drop policy release_session_close on public.auth_sessions;
revoke update(revoked_at,revoke_reason) on public.auth_sessions from saas_control_owner;
revoke update(is_active) on public.hotels from saas_control_owner;
revoke select(theme,tagline,hero,branding),update(theme,tagline,hero,branding,updated_at)
  on public.hotel_profiles from saas_control_owner;
revoke saas_control_owner from postgres granted by postgres restrict;
do $end$
begin
  if exists(select from pg_auth_members where roleid='saas_control_owner'::regrole
      and (inherit_option or set_option or grantor=current_user::regrole))
    then raise exception 'Unexpected residual control plane grants'; end if;
end
$end$;
