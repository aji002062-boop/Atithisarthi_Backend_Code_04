set local lock_timeout='3s';
set local statement_timeout='30s';
do $roles$
begin
 if current_user<>'postgres' or not exists (select from pg_roles where rolname='saas_control_owner'
    and not (rolcanlogin or rolsuper or rolbypassrls or rolcreaterole or rolcreatedb))
    or exists(select from pg_auth_members where roleid='saas_control_owner'::regrole
      and (inherit_option or set_option or grantor=current_user::regrole))
 then raise exception 'Unexpected platform role'; end if;
 grant saas_control_owner to postgres with admin false,inherit false,set true granted by postgres;
end $roles$;
set local role saas_control_owner;

-- An invoice ID is always looked up within the authorized business. Never
-- project arbitrary snapshots, reference digests or internal notes to the PDF.
create function saas_control.founder_document(sid uuid,sv bigint,tid uuid,doc uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog,saas_control as $doc$
declare result jsonb;
begin
 if tid is null then raise insufficient_privilege; end if;
 perform saas_control.authorize(sid,sv,'tenants.get',tid);
 if doc is not null then
  select jsonb_build_object('kind','invoice','business',b.display_name,'number',i.number,
    'issued',i.created_at,'start',i.period_start,'end',i.period_end,'net',i.amount_minor,
    'tax',i.tax_minor,'total',i.total_minor,'currency',i.currency,'plan',i.snapshot->>'name',
    'interval',i.snapshot->>'interval','taxBps',i.snapshot->'taxBps',
    'paid',coalesce(i.snapshot->>'documentMode'='private_offline',false),
    'method',i.snapshot->>'method','reference',right(i.snapshot->>'referenceEnd',4),
    'credit',coalesce((select sum(c.amount_minor) from saas_control.credits c
      where c.tenant_id=i.tenant_id and c.invoice_id=i.id),0))
   into result from saas_control.invoices i join public.tenants b on b.id=i.tenant_id
   where i.tenant_id=tid and i.id=doc;
 else
  select jsonb_build_object('kind','handover','business',b.display_name,'slug',h.slug,
    'type',l.business_type,'issued',statement_timestamp(),'plan',c.snapshot->>'name',
    'status',case when s.status in ('trialing','paid_active','complimentary') and s.period_ends_at<=statement_timestamp()
       then case when s.grace_ends_at>statement_timestamp() then 'grace' else 'expired' end else s.status end,
    'end',s.period_ends_at,'site',case when l.previous_routing is not null and
       saas_control.site_access(tid,h.id,d.hostname,h.is_active) in ('on','cash') then d.hostname end,
    'access',l.state='approved_for_test' and h.is_active and b.status='active' and l.verified_owner_id is not null
        and (l.legacy_enrolled_at is not null or (l.private_client_at is not null and s.status in ('trialing','paid_active','complimentary')
          and s.period_ends_at>statement_timestamp())),
    'pos',coalesce(c.snapshot#>>'{capabilities,pos}'='true',false),
    'pms',coalesce(c.snapshot#>>'{capabilities,pms}'='true',false))
   into result from saas_control.tenant_lifecycle l join public.tenants b on b.id=l.tenant_id
   join public.hotels h on h.id=l.property_id and h.tenant_id=l.tenant_id
   left join saas_control.domains d on d.id=l.release_domain and d.tenant_id=tid and d.property_id=h.id
   left join saas_control.subscriptions s on s.tenant_id=l.tenant_id
   left join saas_control.contracts c on c.id=s.contract_id and c.tenant_id=tid
   where l.tenant_id=tid;
 end if;
 if result is null then raise insufficient_privilege; end if;
 return result;
end $doc$;

create function saas_control.founder_revenue(sid uuid,sv bigint,yr integer)
returns jsonb language plpgsql security definer set search_path=pg_catalog,saas_control as $report$
declare t timestamptz:=statement_timestamp(); first_day timestamptz; next_year timestamptz;
begin
 perform saas_control.authorize(sid,sv,'tenants.list',null);
 perform saas_control.authorize(sid,sv,'tenants.get',null);
 perform saas_control.authorize(sid,sv,'usage.get',null);
 if yr is null or yr not between 2000 and 2100 then raise invalid_parameter_value; end if;
 first_day:=make_timestamptz(yr,1,1,0,0,0,'Asia/Kolkata');
 next_year:=make_timestamptz(yr+1,1,1,0,0,0,'Asia/Kolkata');
 return (
  with receipts as materialized (
    select i.tenant_id,i.created_at,i.total_minor,i.tax_minor,i.amount_minor,i.period_start,i.period_end,
      i.snapshot->>'interval' as cadence from saas_control.invoices i
     where i.snapshot->>'documentMode'='private_offline' and i.currency='INR' and i.created_at<=t
  ), paid as (
    select tenant_id,min(created_at) as first_paid from receipts group by tenant_id
  ), events as (
    select created_at as at_time,total_minor as gross,tax_minor as tax,0::bigint as credit,1 as n,0 as new_paid from receipts
    union all select cr.created_at,0,0,cr.amount_minor,0,0 from saas_control.credits cr join saas_control.invoices i
      on i.tenant_id=cr.tenant_id and i.id=cr.invoice_id where i.snapshot->>'documentMode'='private_offline' and i.currency='INR'
    union all select first_paid,0,0,0,0,1 from paid
  ), monthly as (
    select extract(month from at_time at time zone 'Asia/Kolkata')::integer as m,
      sum(gross) as gross,sum(tax) as tax,sum(credit) as credit,sum(n) as n,sum(new_paid) as new_paid
    from events where at_time>=first_day and at_time<next_year and at_time<=t group by 1
  ), active as (
    select distinct on (r.tenant_id) r.tenant_id,
      case when r.cadence='year' then r.amount_minor::numeric/12 else r.amount_minor end as monthly_rate
    from receipts r join saas_control.subscriptions s using(tenant_id)
    join saas_control.tenant_lifecycle l using(tenant_id)
    where r.period_start<=t and r.period_end>t and s.status='paid_active' and s.period_ends_at>t
      and l.state='approved_for_test' order by r.tenant_id,r.period_start desc,r.created_at desc
  ), pending as (
    select b.display_name as business, (p.amount_minor+floor((p.amount_minor::numeric*p.tax_bps+5000)/10000)) as amount
    from saas_control.subscriptions s join saas_control.tenant_lifecycle l using(tenant_id)
    join public.tenants b on b.id=l.tenant_id
    join saas_control.contracts c on c.tenant_id=s.tenant_id and c.id=s.contract_id
    join saas_control.plan_versions p on p.id=c.plan_version_id
    where s.status='pending_payment' and l.private_client_at is not null and c.mode='paid' and p.currency='INR'
      and p.tax_reviewed and not exists(select from saas_control.invoices i where i.tenant_id=s.tenant_id and i.contract_id=c.id
       and i.snapshot->>'documentMode' is distinct from 'private_offline')
  )
  select jsonb_build_object('asOf',t,'year',yr,
   'months',(select jsonb_agg(jsonb_build_object('month',m,'gross',coalesce(gross,0),'tax',coalesce(tax,0),
      'credits',coalesce(credit,0),'receipts',coalesce(n,0),'newPaid',coalesce(new_paid,0)) order by m)
      from generate_series(1,12) as series(m) left join monthly using(m)),
   'mrr',coalesce((select round(sum(monthly_rate)) from active),0),
   'arr',coalesce((select round(sum(monthly_rate)*12) from active),0),
   'active',(select count(*) from active),
   'pending',coalesce((select jsonb_agg(jsonb_build_object('business',business,'amount',amount) order by business) from pending),'[]'::jsonb))
 );
end $report$;
revoke all on function saas_control.founder_document(uuid,bigint,uuid,uuid),saas_control.founder_revenue(uuid,bigint,integer) from public,anon,authenticated,service_role;
grant execute on function saas_control.founder_document(uuid,bigint,uuid,uuid),saas_control.founder_revenue(uuid,bigint,integer) to app_tenant_runtime;
reset role;
revoke saas_control_owner from postgres granted by postgres restrict;
-- Recovery: remove the two new read functions only after reverting their UI and API consumers.
