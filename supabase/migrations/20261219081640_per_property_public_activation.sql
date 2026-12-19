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

-- No property or platform flag is changed here. The saved routing snapshot
-- is the per-property approval and is removed by stop_site on withdrawal.
set local role saas_control_owner;
alter table saas_control.domains drop constraint if exists domains_tls_ready_check,
  add constraint domains_tls_ready_check check (not tls_ready or (
    state is not distinct from 'claimed' and verified_at is not null and ownership_checked_at is not null
    and evidence_digest is not null and evidence_digest ~ '^[0-9a-f]{64}$'));

-- Both sides of the legacy exclusion must be indexed for guest requests.
create index tenant_lifecycle_guest_property_idx on saas_control.tenant_lifecycle(property_id);

create function saas_control.site_access(tid uuid,pid bigint,host text,active boolean)
returns text language sql stable set search_path=pg_catalog as $access$
  select case
    when active is not true then 'off'
    when not exists (select from saas_control.tenant_lifecycle l where l.tenant_id=tid or l.property_id=pid) then 'legacy'
    else coalesce((
      select case when l.release_ordering then 'cash' else 'on' end
      from saas_control.tenant_lifecycle l
        join public.tenants t on t.id=l.tenant_id and t.status='active'
        join saas_control.domains d on d.tenant_id=l.tenant_id and d.property_id=l.property_id and d.id=l.release_domain
        join saas_control.subscriptions s on s.tenant_id=l.tenant_id
        join saas_control.contracts c on c.tenant_id=s.tenant_id and c.id=s.contract_id
      where l.tenant_id=tid and l.property_id=pid and l.private_client_at is not null
        and l.state='approved_for_test' and l.previous_routing is not null
        and d.hostname=host and d.state='claimed' and d.tls_ready
        and s.status in ('paid_active','complimentary') and s.period_ends_at>statement_timestamp()
        and c.snapshot#>>'{capabilities,website}'='true'
        and (not l.release_ordering or (l.business_type<>'hotel' and c.snapshot#>>'{capabilities,pos}'='true'))
        and exists(select from saas_control.runtime_config where singleton and enabled)
    ),'off') end
$access$;
revoke all on function saas_control.site_access(uuid,bigint,text,boolean) from public,anon,authenticated,service_role,app_tenant_runtime;
grant execute on function saas_control.site_access(uuid,bigint,text,boolean) to postgres;

CREATE OR REPLACE FUNCTION saas_control.tenant_projection(l saas_control.tenant_lifecycle)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog', 'saas_control'
AS $function$
select jsonb_build_object('tenantId',l.tenant_id,'tenantKey',t.tenant_key,'displayName',t.display_name,'businessType',l.business_type,
  'managed',true,'state',l.state,'privateClient',l.private_client_at is not null,'revision',l.revision,'propertyId',l.property_id::text,'propertySlug',h.slug,'propertyName',h.name,
  'commercialActivation',l.previous_routing is not null,
  'isPubliclyActive',saas_control.site_access(l.tenant_id,l.property_id,h.primary_domain,h.is_active) in ('on','cash'),'subscriptionStatus',saas_control.subscription_projection(l.tenant_id)->>'status','updatedAt',l.updated_at)
from public.tenants t join public.hotels h on h.tenant_id=t.id and h.id=l.property_id where t.id=l.tenant_id
$function$
;

CREATE OR REPLACE FUNCTION saas_control.release_details(tid uuid, pid bigint)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog', 'saas_control'
AS $function$
  select jsonb_build_object(
    'settings',saas_control.settings_policy(l.owner_limits),'ownerPromotions',l.owner_promotions,'reviewed',l.release_reviewed,
    'canRestore',l.previous_homepage is not null,
    'options',(select coalesce(jsonb_object_agg(k,p.theme#>string_to_array(k,'.')),'{}'::jsonb)
      from unnest(saas_control.site_fields()) k where p.theme#>string_to_array(k,'.') is not null),
    'releaseDomain',l.release_domain,'orderingRequested',l.release_ordering,
    'channelReady',exists(select 1 from public.hotel_ordering_settings o
      join public.hotel_feature_settings f on f.tenant_id=o.tenant_id and f.property_id=o.property_id
      where o.tenant_id=tid and o.property_id=pid and not o.secure_online_payment_enabled
        and (not l.release_ordering or (f.enable_food_module and o.cash_on_delivery_enabled
          and not o.manual_upi_payment_enabled and not o.whatsapp_ordering_enabled))),
    'ownershipFresh',exists(select from saas_control.domains d where d.id=l.release_domain and d.tenant_id=tid and d.property_id=pid
      and d.state<>'revoked' and d.ownership_checked_at>now()-interval '24 hours'),
    'publicEnabled',l.previous_routing is not null,
    'ownerVerified',l.recovery_owner is null and exists(select from public.hotel_staff_access f
      where f.tenant_id=tid and f.property_id=pid and f.role='owner' and f.is_active and f.id=l.verified_owner_id),
    'activationAvailable',l.private_client_at is not null and l.state='approved_for_test'
      and exists(select from public.tenants t where t.id=tid and t.status='active')
      and exists(select from saas_control.runtime_config where singleton and enabled),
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
$function$
;

CREATE OR REPLACE FUNCTION saas_control.publish_site(sid uuid, sv bigint, tid uuid, pid bigint, change jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'saas_control'
AS $function$
declare
  proof jsonb:=nullif(current_setting('saas.release_proof',true),'')::jsonb;
  l saas_control.tenant_lifecycle; d saas_control.domains; snap jsonb;
  prior jsonb; checked timestamptz;
begin
  perform saas_control.authorize(sid,sv,'lifecycle.transition',tid);
  perform saas_control.shape(change,array['action','propertyId','domainId','hostname','ordering','ownerApproved','commercialActivation']);
  select * into strict l from saas_control.tenant_lifecycle where tenant_id=tid and property_id=pid for update;
  snap:=saas_control.release_details(tid,pid);
  if snap->>'activationAvailable' is distinct from 'true' or l.release_reviewed is not true
    or l.previous_routing is not null or l.state is distinct from 'approved_for_test'
    or change->'commercialActivation' is distinct from 'true'::jsonb
    or change->'ownerApproved' is distinct from 'true'::jsonb
    or saas_control.private_operations(tid,pid)->>'ownerVerified' is distinct from 'true'
    or snap->>'ownershipFresh' is distinct from 'true'
    or change->'ordering' is distinct from to_jsonb(l.release_ordering)
    or (l.release_ordering and snap->>'food' is distinct from 'true')
    or not exists(select 1 from saas_control.subscriptions s where s.tenant_id=tid
      and s.status in ('paid_active','complimentary') and s.period_ends_at>clock_timestamp())
    then perform saas_control.fail('TASK8_PRODUCTION_ACTIVATION_FORBIDDEN');end if;
  select * into d from saas_control.domains where id=l.release_domain and tenant_id=tid
    and property_id=pid and state='claimed' and ownership_checked_at>clock_timestamp()-interval '24 hours' for update;
  if not found or d.hostname is distinct from change->>'hostname'
    or d.id::text is distinct from change->>'domainId'
    or d.hostname in ('servehotels.xyz','www.servehotels.xyz','admin.servehotels.xyz','app.servehotels.xyz','api.servehotels.xyz','saas.servehotels.xyz')
    then perform saas_control.fail('TASK8_DOMAIN_REQUIRED');end if;
  perform pg_advisory_xact_lock(hashtextextended('domain:'||d.hostname,0));
  if exists(select 1 from public.hotels h where h.id<>pid and (lower(h.primary_domain)=d.hostname
    or lower(h.subdomain)=split_part(d.hostname,'.',1))) then perform saas_control.fail('TASK8_DOMAIN_CONFLICT');end if;
  checked:=clock_timestamp();
  if proof is null or proof->>'sessionId' is distinct from sid::text or proof->>'tenantId' is distinct from tid::text
    or proof->>'propertyId' is distinct from pid::text or proof->>'revision' is distinct from l.revision::text
    or proof->>'domainId' is distinct from d.id::text or proof->>'hostname' is distinct from d.hostname
    or proof->>'challengeDigest' is distinct from d.challenge_digest
    or coalesce(proof->>'evidenceDigest','') !~ '^[0-9a-f]{64}$'
    or coalesce((proof->>'expiresAt')::timestamptz,'-infinity')<=checked
    or (proof->>'expiresAt')::timestamptz>checked+interval '60 seconds'
    then perform saas_control.fail('TASK8_RELEASE_PENDING');end if;
  select jsonb_build_object('primary',primary_domain,'sub',subdomain) into strict prior
    from public.hotels where id=pid and tenant_id=tid and not is_active for update;
  -- No implicit online payments, alternate checkout or staff channel changes.
  update public.hotel_ordering_settings set customer_ordering_enabled=l.release_ordering,updated_at=checked
    where property_id=pid and tenant_id=tid and secure_online_payment_enabled=false
      and (not l.release_ordering or (cash_on_delivery_enabled and not manual_upi_payment_enabled and not whatsapp_ordering_enabled));
  if not found then perform saas_control.fail('TASK8_READINESS_REQUIRED');end if;
  update public.hotel_feature_settings set enable_food_ordering=l.release_ordering,version=version+1,updated_at=checked
    where property_id=pid and tenant_id=tid and (not l.release_ordering or enable_food_module);
  if not found then perform saas_control.fail('TASK8_READINESS_REQUIRED');end if;
  update saas_control.domains set tls_ready=true,verified_at=checked,evidence_digest=proof->>'evidenceDigest'
    where id=d.id and tenant_id=tid and property_id=pid;
  update saas_control.tenant_lifecycle set previous_routing=prior where tenant_id=tid and property_id=pid;
  update public.hotels set is_active=true,primary_domain=d.hostname,subdomain=null
    where id=pid and tenant_id=tid and not is_active;
  if not found then perform saas_control.fail('TASK8_TRANSITION_DENIED');end if;
end $function$
;

-- Change only the release branch. Keep all existing authorization, revision,
-- idempotency, reauthentication and audit checks in the control plane.
do $patch$
declare
  def text:=replace(pg_get_functiondef('saas_control.execute(uuid,bigint,text,jsonb,text,text)'::regprocedure),chr(13),'');
  target text:=$old$payload#>>'{release,action}'='publish' and not exists(
            select 1 from saas_control.runtime_config where singleton and enabled and production_activation)$old$;
begin
  if strpos(def,target)=0 or strpos(def,$old$'reviewed',l.release_reviewed);$old$)=0 then
    raise exception 'Unexpected release guard';
  end if;
  def:=replace(def,target,$new$payload#>>'{release,action}'='publish' and payload#>'{release,commercialActivation}' is distinct from 'true'::jsonb$new$);
  def:=replace(def,$old$'reviewed',l.release_reviewed);$old$,
    $new$'reviewed',l.release_reviewed,'commercialActivation',l.previous_routing is not null);$new$);
  def:=replace(def,$old$'releaseAction',payload#>>'{release,action}',$old$,
    $new$'releaseAction',payload#>>'{release,action}',
        'commercialActivation',(select previous_routing is not null from saas_control.tenant_lifecycle where tenant_id=tid),$new$);
  execute def;
  -- A late renewal must never silently restore a previously expired site.
  def:=pg_get_functiondef('saas_control.record_private_term(uuid,bigint,jsonb)'::regprocedure);
  if strpos(def,'beginning:=greatest(s.period_ends_at,t);')=0 then raise exception 'Unexpected renewal guard';end if;
  execute replace(def,'beginning:=greatest(s.period_ends_at,t);',$term$if l.previous_routing is not null and
      (s.period_ends_at<=t or s.status not in ('paid_active','complimentary')) then
    perform saas_control.stop_site(tid,l.property_id);
  end if;
  beginning:=greatest(s.period_ends_at,t);$term$);
end $patch$;

reset role;
revoke saas_control_owner from postgres granted by postgres restrict;

-- PostgREST computed column, backend only. Read authoritative routing for
-- the supplied property, never trust flags from the composite argument.
create function public.sh_guest_release(public.hotels) returns text
language sql stable security definer set search_path=pg_catalog as $route$
  select saas_control.site_access(h.tenant_id,h.id,h.primary_domain,h.is_active)
    from public.hotels h where h.id=($1).id and h.tenant_id=($1).tenant_id
$route$;
revoke all on function public.sh_guest_release(public.hotels) from public,anon,authenticated,service_role,app_tenant_runtime;
grant execute on function public.sh_guest_release(public.hotels) to service_role;
notify pgrst,'reload schema';
-- Recovery: withdraw any active managed websites via the dashboard first.
-- Retain the read guard during rollback. Restore prior release routines and
-- CHECK (NOT tls_ready) only after confirming zero routing snapshots.
