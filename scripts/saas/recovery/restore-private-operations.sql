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

set local role saas_control_owner;

-- Patch only the named branches of the deployed function and fail on schema drift.
do $patch$
declare def text:=pg_get_functiondef('saas_control.execute(uuid,bigint,text,jsonb,text,text)'::regprocedure);
  part text; replacement text;
begin
  part:=$old$'tenant',saas_control.tenant_projection(l),'operations',saas_control.private_operations(tid,pid),$old$;
  replacement:=$new$'tenant',saas_control.tenant_projection(l),$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  part:=$old$perform saas_control.shape(payload,array['tenantId','revision','state','reason'],array['operations']);$old$;
  replacement:=$new$perform saas_control.shape(payload,array['tenantId','revision','state','reason']);$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  part:=$old$if payload ? 'operations' then
      if tid is null or pid is null or target_state is distinct from 'approved_for_test'
        or l.state not in ('ready_for_review','approved_for_test') or coalesce(length(btrim(reason)),0)<8
        then perform saas_control.fail('TASK8_TRANSITION_DENIED'); end if;
      before_data:=before_data||jsonb_build_object('operations',
        saas_control.save_private_operations(session_uuid,session_version,tid,pid,payload->'operations'));
    end if;
    if l.state=target_state and payload ? 'operations' then
      update saas_control.tenant_lifecycle set revision=revision+1,updated_at=clock_timestamp() where tenant_id=tid returning revision into n;
      result:=jsonb_build_object('tenantId',tid,'state',l.state,'revision',n,'productionActivationApproved',false);
    elsif l.state=target_state then result:=jsonb_build_object('tenantId',tid,'state',l.state,'revision',l.revision,'unchanged',true);$old$;
  replacement:=$new$if l.state=target_state then result:=jsonb_build_object('tenantId',tid,'state',l.state,'revision',l.revision,'unchanged',true);$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  part:=$old$if payload ? 'operations' then
      result:=result||jsonb_build_object('settingsSlug',saas_control.private_operations(tid,pid)->>'slug','operations',payload#>'{operations,settings}');
    end if;
    after_data:=result||jsonb_build_object('reason',reason);$old$;
  replacement:=$new$after_data:=result||jsonb_build_object('reason',reason);$new$;
  if length(def)-length(replace(def,part,''))<>length(part) then raise exception 'Unexpected SaaS function revision'; end if;
  def:=replace(def,part,replacement);
  execute def;
end
$patch$;
drop function saas_control.save_private_operations(uuid,bigint,uuid,bigint,jsonb);
drop function saas_control.private_operations(uuid,bigint);
reset role;
drop policy private_ops_tax_status on public.hotel_room_tax_settings;
drop policy private_ops_feature_update on public.hotel_feature_settings;
revoke select(enable_room_booking,enable_room_service,enable_combined_billing,enable_food_reports,
  enable_room_reports,enable_combined_reports,version),
  update(enable_room_booking,enable_room_service,enable_combined_billing,enable_food_reports,
  enable_room_reports,enable_combined_reports,version,updated_at)
  on public.hotel_feature_settings from saas_control_owner;
revoke select(staff_ordering_enabled),update(staff_ordering_enabled,updated_at)
  on public.hotel_ordering_settings from saas_control_owner;
revoke select(tenant_id,property_id,hotel_slug,is_configured)
  on public.hotel_room_tax_settings from saas_control_owner;
reset role;
revoke saas_control_owner from postgres granted by postgres restrict;
do $end$
begin
  if exists(select from pg_auth_members where roleid='saas_control_owner'::regrole
      and (inherit_option or set_option or grantor=current_user::regrole))
    then raise exception 'Unexpected residual control plane grants'; end if;
end
$end$;
