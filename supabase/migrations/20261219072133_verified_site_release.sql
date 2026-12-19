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
-- No change to production_activation, TLS locks, current websites or data.
-- The non-login control role retains tenant UPDATE RLS on both tables.
grant update(enable_food_ordering) on public.hotel_feature_settings to saas_control_owner;
grant update(primary_domain,subdomain) on public.hotels to saas_control_owner;
grant update(customer_ordering_enabled,secure_online_payment_enabled) on public.hotel_ordering_settings to saas_control_owner;
set local role saas_control_owner;
alter table saas_control.tenant_lifecycle add column previous_routing jsonb;

create function saas_control.stop_site(tid uuid,pid bigint)
returns void language plpgsql set search_path=pg_catalog,saas_control as $$
declare prior jsonb; did uuid;
begin
  select previous_routing,release_domain into strict prior,did from saas_control.tenant_lifecycle
    where tenant_id=tid and property_id=pid for update;
  if prior is not null then
    update public.hotel_ordering_settings set customer_ordering_enabled=false,
      secure_online_payment_enabled=false,updated_at=clock_timestamp()
      where property_id=pid and tenant_id=tid;
    update public.hotel_feature_settings set enable_food_ordering=false,version=version+1,updated_at=clock_timestamp()
      where property_id=pid and tenant_id=tid;
    update saas_control.domains set tls_ready=false where tenant_id=tid and property_id=pid and id=did;
    update public.hotels set is_active=false,primary_domain=prior->>'primary',subdomain=prior->>'sub'
      where tenant_id=tid and id=pid;
  else
    update public.hotels set is_active=false where tenant_id=tid and id=pid and is_active;
  end if;
  update saas_control.tenant_lifecycle set release_reviewed=false,previous_routing=null
    where tenant_id=tid and property_id=pid;
end $$;
revoke all on function saas_control.stop_site(uuid,bigint) from public,anon,authenticated,service_role;

create function saas_control.publish_site(sid uuid,sv bigint,tid uuid,pid bigint,change jsonb)
returns void language plpgsql set search_path=pg_catalog,saas_control as $$
declare
  proof jsonb:=nullif(current_setting('saas.release_proof',true),'')::jsonb;
  l saas_control.tenant_lifecycle; d saas_control.domains; snap jsonb;
  prior jsonb; checked timestamptz;
begin
  perform saas_control.authorize(sid,sv,'lifecycle.transition',tid);
  perform saas_control.shape(change,array['action','propertyId','domainId','hostname','ordering','ownerApproved']);
  select * into strict l from saas_control.tenant_lifecycle where tenant_id=tid and property_id=pid for update;
  snap:=saas_control.release_details(tid,pid);
  if snap->>'publicEnabled' is distinct from 'true' or l.release_reviewed is not true
    or l.previous_routing is not null or l.state is distinct from 'approved_for_test'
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
end $$;
revoke all on function saas_control.publish_site(uuid,bigint,uuid,bigint,jsonb) from public,anon,authenticated,service_role;

-- Replace only the known branches of the canonical, audited step-up RPC.
-- Abort on schema drift instead of overriding any unrelated updates.
do $patch$
declare def text; old text;
begin
  def:=pg_get_functiondef('saas_control.release_details(uuid,bigint)'::regprocedure);
  old:=$p$'orderingRequested',l.release_ordering,$p$;
  if strpos(def,old)=0 then raise exception 'Unknown channel projection';end if;
  def:=replace(def,old,old||$p$
    'channelReady',exists(select 1 from public.hotel_ordering_settings o
      join public.hotel_feature_settings f on f.tenant_id=o.tenant_id and f.property_id=o.property_id
      where o.tenant_id=tid and o.property_id=pid and not o.secure_online_payment_enabled
        and (not l.release_ordering or (f.enable_food_module and o.cash_on_delivery_enabled
          and not o.manual_upi_payment_enabled and not o.whatsapp_ordering_enabled))),$p$);
  execute def;

  def:=replace(pg_get_functiondef('saas_control.change_release(uuid,bigint,uuid,bigint,jsonb)'::regprocedure),chr(13),'');
  old:=$p$perform saas_control.shape(change,array['action','propertyId'],array['site','allow','rules']);$p$;
  if strpos(def,old)=0 then raise exception 'Unknown release format';end if;
  def:=replace(def,old,$p$if act<>'publish' then $p$||old||$p$ end if;$p$);
  old:=$p$update public.hotels set is_active=false where id=pid and tenant_id=tid and is_active;
    update saas_control.tenant_lifecycle set release_reviewed=false where tenant_id=tid;$p$;
  if strpos(def,old)=0 then raise exception 'Unknown withdrawal';end if;
  def:=replace(def,old,'perform saas_control.stop_site(tid,pid);');
  old:=$p$if snap->>'publicEnabled' is distinct from 'true'
      or snap->>'ownershipFresh' is distinct from 'true'
      or not exists(select from saas_control.domains d where d.id=(snap->>'releaseDomain')::uuid and d.tenant_id=tid and d.property_id=pid and d.tls_ready)
      or not exists(select from public.hotel_ordering_settings f where f.property_id=pid and f.tenant_id=tid and f.customer_ordering_enabled=(snap->>'orderingRequested')::boolean) then perform saas_control.fail('TASK8_PRODUCTION_ACTIVATION_FORBIDDEN'); end if;
    update public.hotels set is_active=true where id=pid and tenant_id=tid and is_active is false;
    if not found then perform saas_control.fail('TASK8_TRANSITION_DENIED'); end if;$p$;
  if strpos(def,old)=0 then raise exception 'Unknown publication';end if;
  def:=replace(def,old,'perform saas_control.publish_site(sid,sv,tid,pid,change);');
  execute def;

  def:=replace(pg_get_functiondef('saas_control.execute(uuid,bigint,text,jsonb,text,text)'::regprocedure),chr(13),'');
  old:=$p$or payload#>>'{release,action}'='publish'$p$;
  if strpos(def,old)=0 then raise exception 'Unknown private policy';end if;
  def:=replace(def,old,$p$or (payload#>>'{release,action}'='publish' and not exists(
            select 1 from saas_control.runtime_config where singleton and enabled and production_activation))$p$);
  old:='update public.hotels set is_active=false where tenant_id=tid and id=pid and is_active;';
  if strpos(def,old)=0 then raise exception 'Unknown suspension';end if;
  def:=replace(def,old,'perform saas_control.stop_site(tid,pid);');
  old:=$p$'releaseAction',payload#>>'{release,action}',$p$;
  if strpos(def,old)=0 then raise exception 'Unknown release audit';end if;
  def:=replace(def,old,old||$p$
        'productionActivationApproved',payload#>>'{release,action}'='publish',
        'releaseDomain',payload#>>'{release,domainId}','ordering',payload#>'{release,ordering}',
        'ownerApproved',payload#>'{release,ownerApproved}',$p$);
  execute def;
end $patch$;
reset role;
revoke saas_control_owner from postgres granted by postgres restrict;
