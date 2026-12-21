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

-- Private, read-only lookup. Creation, audit and ownership timestamps still go
-- through the original domains.claim / domains.verify commands. No backfill.
set local role saas_control_owner;
create function saas_control.platform_site_context(
  sid uuid, ver bigint, tid uuid, pid bigint, rev bigint, host_name text, purpose text)
returns jsonb language plpgsql security definer set search_path=pg_catalog,saas_control as $fn$
declare
  l saas_control.tenant_lifecycle;
  d saas_control.domains;
  label text:=split_part(host_name,'.',1);
begin
  perform saas_control.authorize(sid,ver,'tenants.get',tid);
  if purpose='publish' then
    perform saas_control.authorize(sid,ver,'lifecycle.transition',tid);
  elsif purpose in ('provision','preview') then
    perform saas_control.authorize(sid,ver,'domains.claim',tid);
    perform saas_control.authorize(sid,ver,'domains.verify',tid);
  else perform saas_control.fail('TASK8_PLATFORM_SCOPE'); end if;

  select * into l from saas_control.tenant_lifecycle where tenant_id=tid and property_id=pid for update;
  if not found or l.revision is distinct from rev or l.private_client_at is null
      or l.legacy_enrolled_at is not null or l.previous_routing is not null
      or (l.state<>'approved_for_test' and not (purpose='preview' and l.state='suspended'))
      or host_name is null or host_name<>label||'.servehotels.xyz'
      or label !~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$' or label like '%--%'
      or label in ('www','api','admin','app','saas','auth','staff','mail','owner','dashboard')
      or not exists(select from public.hotels h where h.tenant_id=tid and h.id=pid and not h.is_active)
      or (purpose<>'preview' and saas_control.release_details(tid,pid)->>'website' is distinct from 'true')
    then perform saas_control.fail('TASK8_PLATFORM_SCOPE'); end if;

  if exists(select from public.hotels h where h.id<>pid and
    (lower(h.primary_domain)=host_name or lower(h.subdomain)=label or lower(h.slug)=label))
    then perform saas_control.fail('TASK8_DOMAIN_CONFLICT'); end if;
  select * into d from saas_control.domains where hostname=host_name;
  if found and (d.tenant_id<>tid or d.property_id<>pid or d.state<>'claimed')
    then perform saas_control.fail('TASK8_DOMAIN_CONFLICT'); end if;
  if d.id is not null and d.kind<>'platform' then
    if purpose='publish' then return null; end if;
    perform saas_control.fail('TASK8_DOMAIN_CONFLICT');
  end if;
  if purpose='publish' and (d.id is null or d.id is distinct from l.release_domain)
    then perform saas_control.fail('TASK8_PLATFORM_SCOPE'); end if;
  return jsonb_build_object('tenantId',tid,'propertyId',pid::text,'revision',l.revision,
    'hostname',host_name,'domainId',d.id,'challengeDigest',d.challenge_digest);
end $fn$;
revoke all on function saas_control.platform_site_context(uuid,bigint,uuid,bigint,bigint,text,text) from public,anon,authenticated,service_role;
grant execute on function saas_control.platform_site_context(uuid,bigint,uuid,bigint,bigint,text,text) to app_tenant_runtime;
reset role;
revoke saas_control_owner from postgres granted by postgres restrict;
-- Recovery: roll back UI then API. Retain existing claims. This isolated function
-- can be dropped once unused. Previously provisioned hosts then require manual TXT.
