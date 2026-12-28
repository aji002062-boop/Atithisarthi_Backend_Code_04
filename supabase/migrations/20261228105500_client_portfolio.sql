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
-- Both projections are read only. Keep authorisation in the database as well as the API.
set local role saas_control_owner;
create function saas_control.client_portfolio(sid uuid,sv bigint)
returns jsonb language plpgsql security definer set search_path=pg_catalog,saas_control as $portfolio$
declare t timestamptz:=clock_timestamp(); m timestamptz:=date_trunc('month',t,'Asia/Kolkata');
begin
  -- A property-specific grant cannot view a platform-wide financial summary.
  perform saas_control.authorize(sid,sv,'tenants.list',null);
  perform saas_control.authorize(sid,sv,'tenants.get',null);
  perform saas_control.authorize(sid,sv,'usage.get',null);
  return jsonb_build_object('asOf',t,'dbBytes',pg_database_size(current_database()),
    'clients',coalesce((
      select jsonb_agg(jsonb_build_object(
        'tenantId',l.tenant_id,'state',l.state,'name',b.display_name,'slug',h.slug,
        'model',l.business_type,'legacy',l.legacy_enrolled_at is not null,
        'ownerReady',l.verified_owner_id is not null,'privateClient',l.private_client_at is not null,
        'published',l.previous_routing is not null,'reviewed',l.release_reviewed,
        'steps',coalesce((select jsonb_agg(step order by step) from saas_control.onboarding_steps x where x.tenant_id=l.tenant_id),'[]'::jsonb),
        'status',case when s.status is null then 'unassigned'
          when s.status in ('suspended','cancelled','pending_payment') or s.period_ends_at>t then s.status
          when s.grace_ends_at>t then 'grace' else 'expired' end,
        'end',s.period_ends_at,'grace',s.grace_ends_at,
        'received',coalesce(p.total,0),'receipts',coalesce(p.n,0)
      ) order by s.period_ends_at nulls last,l.tenant_id)
      from saas_control.tenant_lifecycle l
      join public.tenants b on b.id=l.tenant_id
      join public.hotels h on h.id=l.property_id and h.tenant_id=l.tenant_id
      left join saas_control.subscriptions s on s.tenant_id=l.tenant_id
      left join (select tenant_id,count(*) n,sum(total_minor) total from saas_control.invoices
        where created_at>=m and created_at<=t and currency='INR' and snapshot->>'documentMode'='private_offline'
        group by tenant_id) p on p.tenant_id=l.tenant_id
    ),'[]'::jsonb));
end $portfolio$;
create function saas_control.owner_term(sid uuid,sv bigint,actor bigint)
returns jsonb language plpgsql security definer set search_path=pg_catalog,saas_control as $term$
declare tid uuid:=nullif(current_setting('app.tenant_id',true),'')::uuid;
  pid bigint:=nullif(current_setting('app.property_id',true),'')::bigint;
  t timestamptz:=clock_timestamp();
begin
  perform saas_control.can_use(sid,sv,tid,pid,'continuity','read');
  if not exists(select from public.auth_sessions s join public.hotel_staff_access a on a.id=s.staff_access_id
    where s.id=sid and s.version=sv and s.principal_type='hotel_staff' and s.revoked_at is null
    and s.latest_access_expires_at>t and s.refresh_expires_at>t and a.id=actor and a.role='owner'
    and a.is_active and a.tenant_id=tid and a.property_id=pid)
    then perform saas_control.fail('TASK8_OWNER_SCOPE_INVALID'); end if;
  return (select jsonb_build_object('asOf',t,'status',s.status,'end',s.period_ends_at,'grace',s.grace_ends_at)
    from saas_control.subscriptions s join saas_control.tenant_lifecycle l using(tenant_id)
    where s.tenant_id=tid and l.property_id=pid and s.status in ('trialing','complimentary','paid_active'));
end $term$;
revoke all on function saas_control.client_portfolio(uuid,bigint),saas_control.owner_term(uuid,bigint,bigint) from public,anon,authenticated;
grant execute on function saas_control.client_portfolio(uuid,bigint),saas_control.owner_term(uuid,bigint,bigint) to app_tenant_runtime;
reset role;
revoke saas_control_owner from postgres granted by postgres restrict;
-- Recovery after application rollback: drop only these two signatures, without cascade.
