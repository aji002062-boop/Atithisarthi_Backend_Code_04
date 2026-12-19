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

-- Enrollment is an explicit, authenticated change for one existing property.
-- No backfill, tenant cloning, plan assignment or public routing change.
set local role saas_control_owner;
alter table saas_control.tenant_lifecycle add column legacy_enrolled_at timestamptz;

-- Called only by the scoped tenants.get / lifecycle.transition operations.
-- The review digest binds the existing identity and owner without returning staff IDs.
create function saas_control.enrollment_preview(tid uuid)
returns jsonb language plpgsql stable set search_path=pg_catalog,saas_control as $preview$
declare item record; owner_id bigint; ready boolean; summary jsonb;
begin
  if nullif(current_setting('saas.tenant_id',true),'')::uuid is distinct from tid or tid is null then
    perform saas_control.fail('TASK8_GRANT_REQUIRED');
  end if;
  select h.id,h.slug,h.name,h.primary_domain,h.subdomain,h.is_active,t.status into item
    from public.hotels h join public.tenants t on t.id=h.tenant_id
    where h.tenant_id=tid and not exists(select from public.hotels x where x.tenant_id=tid and x.id<>h.id);
  if not found then return jsonb_build_object('eligible',false); end if;
  select min(id) into owner_id from public.hotel_staff_access where tenant_id=tid and property_id=item.id
    and hotel_slug=item.slug and role='owner' and is_active having count(*)=1;
  ready:=item.is_active and item.status='active' and owner_id is not null and length(item.primary_domain)>3
    and exists(select from public.hotel_profiles where property_id=item.id and tenant_id=tid and hotel_slug=item.slug)
    and not exists(select from saas_control.tenant_lifecycle where tenant_id=tid or property_id=item.id)
    and not exists(select from saas_control.subscriptions where tenant_id=tid)
    and not exists(select from saas_control.contracts where tenant_id=tid);
  summary:=jsonb_build_object('propertyId',item.id::text,'slug',item.slug,'hostname',lower(item.primary_domain),
    'eligible',coalesce(ready,false),'singleOwner',owner_id is not null);
  return summary||jsonb_build_object('review',saas_control.digest(jsonb_build_array(tid,to_jsonb(item),owner_id,summary)));
end $preview$;
revoke all on function saas_control.enrollment_preview(uuid) from public,anon,authenticated,service_role,app_tenant_runtime;

create function saas_control.enroll_existing(sid uuid,sv bigint,tid uuid,entry jsonb)
returns jsonb language plpgsql set search_path=pg_catalog,saas_control as $enroll$
declare actor bigint; pid bigint; preview jsonb; enrolled timestamptz:=clock_timestamp(); oid_ bigint;
begin
  actor:=saas_control.authorize(sid,sv,'lifecycle.transition',tid);
  perform saas_control.authorize(sid,sv,'tenants.create',tid);
  perform saas_control.authorize(sid,sv,'onboarding.save',tid);
  perform saas_control.authorize(sid,sv,'owner.assign',tid);
  perform saas_control.shape(entry,array['propertyId','slug','businessType','review','ownerConfirmed','preserveAccess']);
  if tid is null or entry->'ownerConfirmed' is distinct from 'true'::jsonb
    or entry->'preserveAccess' is distinct from 'true'::jsonb
    or coalesce(entry->>'businessType','') not in ('hotel','restaurant','hotel_restaurant')
    then perform saas_control.fail('TASK8_ENROLLMENT_INVALID');end if;
  pid:=(entry->>'propertyId')::bigint;
  perform pg_advisory_xact_lock(hashtextextended('enrollment:'||tid::text,0));
  perform 1 from public.hotels where tenant_id=tid and id=pid and is_active and slug=entry->>'slug' for update;
  if not found then perform saas_control.fail('TASK8_ENROLLMENT_CONFLICT');end if;
  preview:=saas_control.enrollment_preview(tid);
  if preview->>'eligible' is distinct from 'true' or preview->>'review' is distinct from entry->>'review'
    or preview->>'propertyId' is distinct from entry->>'propertyId' or preview->>'slug' is distinct from entry->>'slug'
    then perform saas_control.fail('TASK8_ENROLLMENT_CONFLICT');end if;
  select min(id) into oid_ from public.hotel_staff_access where tenant_id=tid and property_id=pid and role='owner'
    and is_active and hotel_slug=entry->>'slug' having count(*)=1;
  if oid_ is null or saas_control.enrollment_preview(tid) is distinct from preview
    then perform saas_control.fail('TASK8_ENROLLMENT_CONFLICT');end if;
  insert into saas_control.tenant_lifecycle(tenant_id,property_id,business_type,state,revision,created_by,
    private_client_at,legacy_enrolled_at,verified_owner_id,release_reviewed,release_ordering)
  values(tid,pid,entry->>'businessType','approved_for_test',1,actor,enrolled,enrolled,oid_,false,false);
  return jsonb_build_object('tenantId',tid,'propertyId',pid::text,'propertySlug',entry->>'slug',
    'businessType',entry->>'businessType','managed',true,'legacyEnrolled',true,'revision',1,'ownerConfirmed',true,
    'commercialActivation',false,'isPubliclyActive',false,'productionActivationApproved',false,'existingAccessPreserved',true);
end $enroll$;
revoke all on function saas_control.enroll_existing(uuid,bigint,uuid,jsonb) from public,anon,authenticated,service_role,app_tenant_runtime;

-- Fail the entire migration if an upstream function no longer matches the reviewed guard.
do $patch$
declare def text; target text; replacement text;
begin
  -- execute
  def:=replace(pg_get_functiondef('saas_control.execute'::regproc),chr(13),'');
  target:=$old$  if tid is not null then
    select * into l from saas_control.tenant_lifecycle where tenant_id=tid for update;$old$;
  replacement:=$new$  if operation='lifecycle.transition' and payload ? 'enrollment' then
    perform saas_control.shape(payload,array['tenantId','enrollment','reason']);
    reason:=btrim(payload->>'reason');
    if coalesce(length(reason),0) not between 8 and 500 then perform saas_control.fail('TASK8_REASON_REQUIRED');end if;
    result:=saas_control.enroll_existing(session_uuid,session_version,tid,payload->'enrollment');
    before_data:=jsonb_build_object('managed',false,'commercialActivation',false);
    after_data:=result||jsonb_build_object('reason',reason,'releaseAction','enroll');
  else
  if tid is not null then
    select * into l from saas_control.tenant_lifecycle where tenant_id=tid for update;$new$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected execute definition'; end if;
  def:=replace(def,target,replacement);
  target:=$old$'steps','[]'::jsonb,'subscription',null$old$;
  replacement:=$new$'enrollment',saas_control.enrollment_preview(tid),'steps','[]'::jsonb,'subscription',null$new$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected execute definition'; end if;
  def:=replace(def,target,replacement);
  target:=$old$migration or owner changes require separate authorization.$old$;
  replacement:=$new$use the enrollment review to manage commercial access.$new$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected execute definition'; end if;
  def:=replace(def,target,replacement);
  target:=$old$    pid:=l.property_id;
    if l.private_client_at$old$;
  replacement:=$new$    pid:=l.property_id;
    if l.legacy_enrolled_at is not null and not read_operation then
      -- Enrollment manages commercial access only. Existing operations and owner identity stay in place.
      if operation='lifecycle.transition' then
        if payload->>'state' is distinct from 'approved_for_test' or payload ? 'operations'
          or coalesce(payload#>>'{release,action}','') not in ('channels','review','publish','withdraw')
          then perform saas_control.fail('TASK8_CLIENT_RESTRICTED');end if;
      elsif operation='domains.claim' then
        if not exists(select from public.hotels where id=pid and tenant_id=tid and is_active
          and lower(primary_domain)=payload->>'hostname') then perform saas_control.fail('TASK8_DOMAIN_REQUIRED');end if;
      elsif operation in ('subscriptions.assign','subscriptions.change') then
        if (operation='subscriptions.assign' and coalesce(payload->>'mode','') not in ('paid','complimentary'))
          or not exists(select from saas_control.plan_versions v where v.id=(payload->>'planVersionId')::uuid
            and v.capabilities->>'website'='true' and v.tax_reviewed and v.retired_at is null
            and v.amount_minor>0 and v.currency='INR'
            and (l.business_type='restaurant' or v.capabilities->>'pms'='true')
            and (l.business_type='hotel' or v.capabilities->>'pos'='true'))
          then perform saas_control.fail('TASK8_PLAN_BELOW_USAGE');end if;
      elsif operation not in ('domains.verify','subscriptions.cancel') then
        perform saas_control.fail('TASK8_CLIENT_RESTRICTED');
      end if;
    end if;
    if l.private_client_at$new$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected execute definition'; end if;
  def:=replace(def,target,replacement);
  target:=$old$'isPubliclyActive',(select is_active from public.hotels where id=pid and tenant_id=tid)$old$;
  replacement:=$new$'isPubliclyActive',(select saas_control.site_access(tenant_id,id,primary_domain,is_active) in ('on','cash')
         from public.hotels where id=pid and tenant_id=tid)$new$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected execute definition'; end if;
  def:=replace(def,target,replacement);
  target:=$old$  end case;
  if not read_operation then$old$;
  replacement:=$new$  end case;
  end if;
  if not read_operation then$new$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected execute definition'; end if;
  def:=replace(def,target,replacement);
  execute def;

  -- tenant_projection
  def:=replace(pg_get_functiondef('saas_control.tenant_projection'::regproc),chr(13),'');
  target:=$old$'managed',true,'state'$old$;
  replacement:=$new$'managed',true,'legacyEnrolled',l.legacy_enrolled_at is not null,'state'$new$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected tenant_projection definition'; end if;
  def:=replace(def,target,replacement);
  execute def;

  -- can_use
  def:=replace(pg_get_functiondef('saas_control.can_use'::regproc),chr(13),'');
  target:=$old$if not found then return jsonb_build_object('allowed',true,'managed',false$old$;
  replacement:=$new$-- Keep the existing, already authenticated staff policy for grandfathered operations.
  if not found or (l.legacy_enrolled_at is not null and l.property_id=property_bigint and l.state='approved_for_test') then return jsonb_build_object('allowed',true,'managed',false$new$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected can_use definition'; end if;
  def:=replace(def,target,replacement);
  execute def;

  -- resource_quota_guard
  def:=replace(pg_get_functiondef('saas_control.resource_quota_guard'::regproc),chr(13),'');
  target:=$old$if not found then return new; end if;$old$;
  replacement:=$new$if not found or (l.legacy_enrolled_at is not null and resource in ('staff','rooms') and l.state='approved_for_test') then return new; end if;$new$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected resource_quota_guard definition'; end if;
  def:=replace(def,target,replacement);
  execute def;

  -- catalogue_quota_guard
  def:=replace(pg_get_functiondef('saas_control.catalogue_quota_guard'::regproc),chr(13),'');
  target:=$old$and state='approved_for_test';$old$;
  replacement:=$new$and state='approved_for_test' and legacy_enrolled_at is null;$new$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected catalogue_quota_guard definition'; end if;
  def:=replace(def,target,replacement);
  execute def;

  -- issue_owner_recovery
  def:=replace(pg_get_functiondef('saas_control.issue_owner_recovery'::regproc),chr(13),'');
  target:=$old$and state='approved_for_test' for update$old$;
  replacement:=$new$and state='approved_for_test' and legacy_enrolled_at is null for update$new$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected issue_owner_recovery definition'; end if;
  def:=replace(def,target,replacement);
  execute def;

  -- readiness
  def:=replace(pg_get_functiondef('saas_control.readiness'::regproc),chr(13),'');
  target:=$old$  counts:=saas_control.usage(tid);$old$;
  replacement:=$new$  counts:=saas_control.usage(tid);
  if l.legacy_enrolled_at is not null then
    -- Existing records are reviewed directly. Never manufacture completed onboarding steps.
    select exists(select from public.hotel_staff_access a where a.tenant_id=tid and a.property_id=l.property_id
      and a.role='owner' and a.id=l.verified_owner_id and a.is_active) into owner_ok;
    select exists(select from saas_control.subscriptions s join saas_control.contracts c
      on c.tenant_id=s.tenant_id and c.id=s.contract_id where s.tenant_id=tid and s.status in ('paid_active','complimentary')
      and s.period_ends_at>clock_timestamp() and c.snapshot#>>'{capabilities,website}'='true') into eligible;
    configured:=owner_ok and l.state='approved_for_test' and exists(
      select from public.hotels h join public.hotel_profiles p on p.property_id=h.id and p.tenant_id=h.tenant_id
        join public.tenants t on t.id=h.tenant_id
      where h.tenant_id=tid and h.id=l.property_id and h.is_active and t.status='active' and h.slug=p.hotel_slug);
    return jsonb_build_object('tenantId',tid,'ownerAssigned',owner_ok,'usage',counts,'legacyEnrolled',true,
      'draftConfigurationReady',configured,'subscriptionEligible',eligible,'configurationReady',configured and eligible,
      'productionActivationApproved',l.previous_routing is not null);
  end if;$new$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected readiness definition'; end if;
  def:=replace(def,target,replacement);
  execute def;

  -- record_private_term
  def:=replace(pg_get_functiondef('saas_control.record_private_term'::regproc),chr(13),'');
  target:=$old$or s.status not in ('trialing','complimentary','paid_active','cancelled')$old$;
  replacement:=$new$or (s.status not in ('trialing','complimentary','paid_active','cancelled')
      and not (l.legacy_enrolled_at is not null and s.status='pending_payment'))$new$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected record_private_term definition'; end if;
  def:=replace(def,target,replacement);
  target:=$old$beginning:=greatest(s.period_ends_at,t);$old$;
  replacement:=$new$beginning:=case when l.legacy_enrolled_at is not null and s.status='pending_payment' then t
                 else greatest(s.period_ends_at,t) end;$new$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected record_private_term definition'; end if;
  def:=replace(def,target,replacement);
  execute def;

  -- site_access
  def:=replace(pg_get_functiondef('saas_control.site_access'::regproc),chr(13),'');
  target:=$old$    else coalesce(($old$;
  replacement:=$new$    when exists(select from saas_control.tenant_lifecycle l where l.tenant_id=tid and l.property_id=pid
      and l.legacy_enrolled_at is not null and l.state='approved_for_test' and l.previous_routing is null)
      then 'legacy'
    else coalesce(($new$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected site_access definition'; end if;
  def:=replace(def,target,replacement);
  target:=$old$and d.hostname=host and d.state$old$;
  replacement:=$new$and d.hostname=lower(host) and d.state$new$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected site_access definition'; end if;
  def:=replace(def,target,replacement);
  execute def;

  -- release_details
  def:=replace(pg_get_functiondef('saas_control.release_details'::regproc),chr(13),'');
  target:=$old$    'channelReady',exists(select 1 from public.hotel_ordering_settings o$old$;
  replacement:=$new$    'legacyHostname',case when l.legacy_enrolled_at is not null then
      (select lower(primary_domain) from public.hotels where id=pid and tenant_id=tid) end,
    'channelReady',case when l.legacy_enrolled_at is not null then
      not l.release_ordering or exists(select from public.hotel_ordering_settings o
        join public.hotel_feature_settings f using (tenant_id,property_id)
        where o.tenant_id=tid and o.property_id=pid and o.customer_ordering_enabled
          and f.enable_food_module and o.cash_on_delivery_enabled)
    else exists(select 1 from public.hotel_ordering_settings o$new$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected release_details definition'; end if;
  def:=replace(def,target,replacement);
  target:=$old$and not o.whatsapp_ordering_enabled))),$old$;
  replacement:=$new$and not o.whatsapp_ordering_enabled))) end,$new$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected release_details definition'; end if;
  def:=replace(def,target,replacement);
  execute def;

  -- change_release
  def:=replace(pg_get_functiondef('saas_control.change_release'::regproc),chr(13),'');
  target:=$old$and h.is_active=false)$old$;
  replacement:=$new$and (h.is_active=false or exists(
        select from saas_control.tenant_lifecycle p join saas_control.domains d on d.property_id=p.property_id and d.tenant_id=p.tenant_id
          where p.tenant_id=tid and p.property_id=pid and p.legacy_enrolled_at is not null and p.previous_routing is null
            and d.hostname=lower(h.primary_domain) and d.state='claimed' and d.id=(change->>'domainId')::uuid)))$new$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected change_release definition'; end if;
  def:=replace(def,target,replacement);
  target:=$old$  if act='permissions' then$old$;
  replacement:=$new$  if exists(select from saas_control.tenant_lifecycle where tenant_id=tid and property_id=pid and legacy_enrolled_at is not null) then
    select previous_routing is not null into strict active from saas_control.tenant_lifecycle where tenant_id=tid and property_id=pid;
  end if;
  if act='permissions' then$new$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected change_release definition'; end if;
  def:=replace(def,target,replacement);
  execute def;

  -- publish_site
  def:=replace(pg_get_functiondef('saas_control.publish_site'::regproc),chr(13),'');
  target:=$old$    or saas_control.private_operations(tid,pid)->>'ownerVerified' is distinct from 'true'$old$;
  replacement:=$new$    or (case when l.legacy_enrolled_at is null then saas_control.private_operations(tid,pid)
             else snap end)->>'ownerVerified' is distinct from 'true'
    or snap->>'channelReady' is distinct from 'true'$new$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected publish_site definition'; end if;
  def:=replace(def,target,replacement);
  target:=$old$    from public.hotels where id=pid and tenant_id=tid and not is_active for update;$old$;
  replacement:=$new$    from public.hotels where id=pid and tenant_id=tid and
      ((l.legacy_enrolled_at is null and not is_active)
        or (l.legacy_enrolled_at is not null and is_active and lower(primary_domain)=d.hostname)) for update;
  if l.legacy_enrolled_at is null then$new$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected publish_site definition'; end if;
  def:=replace(def,target,replacement);
  target:=$old$  update saas_control.domains set tls_ready=true$old$;
  replacement:=$new$  end if;
  update saas_control.domains set tls_ready=true$new$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected publish_site definition'; end if;
  def:=replace(def,target,replacement);
  target:=$old$  update public.hotels set is_active=true$old$;
  replacement:=$new$  -- Commercial access on an existing host is enforced by site_access and guestOrdering.
  -- Leave its original hotel, channel and gateway records byte-for-byte intact.
  if l.legacy_enrolled_at is not null then return;end if;
  update public.hotels set is_active=true$new$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected publish_site definition'; end if;
  def:=replace(def,target,replacement);
  execute def;

  -- stop_site
  def:=replace(pg_get_functiondef('saas_control.stop_site'::regproc),chr(13),'');
  target:=$old$  if prior is not null then$old$;
  replacement:=$new$  if exists(select from saas_control.tenant_lifecycle where tenant_id=tid and property_id=pid and legacy_enrolled_at is not null) then
    update saas_control.domains set tls_ready=false where tenant_id=tid and property_id=pid and id=did and tls_ready;
  elsif prior is not null then$new$;
  if strpos(def,target)=0 or strpos(substr(def,strpos(def,target)+length(target)),target)>0 then raise exception 'Unexpected stop_site definition'; end if;
  def:=replace(def,target,replacement);
  execute def;

end $patch$;

reset role;
revoke saas_control_owner from postgres granted by postgres restrict;
-- Recovery: withdraw each approved legacy release using the admin dashboard.
-- Disable new enrollment in the UI if needed. Keep the access guards and
-- provenance column for existing rows. Never delete tenants, contracts or audit history.
