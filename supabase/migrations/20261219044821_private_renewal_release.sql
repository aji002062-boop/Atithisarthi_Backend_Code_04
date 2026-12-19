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
-- Record a payment already received outside ServeHotels. No provider call.
-- Existing immutable invoices are the source of truth, including duplicate detection.
set local role saas_control_owner;
alter table saas_control.subscriptions drop constraint subscriptions_status_check,
  add constraint subscriptions_status_check check(status in
    ('trialing','pending_payment','test_active','complimentary','cancelled','suspended','paid_active'));
create unique index private_receipt_reference on saas_control.invoices ((snapshot->>'receiptDigest'))
  where snapshot->>'documentMode'='private_offline';
alter table saas_control.tenant_lifecycle add column release_domain uuid,
  add column release_ordering boolean not null default false;
alter table saas_control.domains add column ownership_checked_at timestamptz;
create unique index release_domain_identity on saas_control.domains(tenant_id,id);
alter table saas_control.tenant_lifecycle add constraint release_domain_scope
  foreign key(tenant_id,release_domain) references saas_control.domains(tenant_id,id);

create function saas_control.record_private_term(tid uuid,actor bigint,entry jsonb)
returns jsonb language plpgsql set search_path=pg_catalog,saas_control as $term$
declare
  l saas_control.tenant_lifecycle; s saas_control.subscriptions; p saas_control.plan_versions;
  previous saas_control.contracts; c saas_control.contracts; inv saas_control.invoices;
  t timestamptz:=clock_timestamp(); beginning timestamptz; ending timestamptz; tax bigint;
  ref text:=upper(btrim(entry->>'reference')); digest text; capacity jsonb; doc uuid:=gen_random_uuid();
begin
  perform saas_control.shape(entry,array['tenantId','mode','contractId','planVersionId','amountMinor',
    'method','reference','confirmed','reason']);
  select * into strict l from saas_control.tenant_lifecycle where tenant_id=tid for update;
  select * into strict s from saas_control.subscriptions where tenant_id=tid for update;
  select * into strict previous from saas_control.contracts where tenant_id=tid and id=s.contract_id;
  if l.private_client_at is null or l.state not in('approved_for_test','suspended')
    or s.status not in ('trialing','complimentary','paid_active','cancelled')
    or (entry->>'contractId')::uuid is distinct from s.contract_id
    or l.recovery_owner is not null or not exists(select from public.hotel_staff_access
      where tenant_id=tid and property_id=l.property_id and id=l.verified_owner_id and role='owner' and is_active)
    then perform saas_control.fail('TASK8_CONTRACT_CONFLICT'); end if;
  if not coalesce(entry->'confirmed'='true'::jsonb and entry->>'method' in ('bank','cash','upi','cheque')
    and length(btrim(entry->>'reason')) between 8 and 500 and ref ~ '^[A-Z0-9][A-Z0-9._/-]{5,63}$'
    and entry->>'amountMinor' ~ '^[1-9][0-9]{0,12}$',false)
    then perform saas_control.fail('TASK8_RECEIPT_INVALID'); end if;
  select * into p from saas_control.plan_versions where id=(entry->>'planVersionId')::uuid
    and retired_at is null and tax_reviewed and currency='INR' and amount_minor>0 for share;
  if not found or (s.period_ends_at>t and previous.plan_version_id<>p.id)
    then perform saas_control.fail('TASK8_PLAN_CHANGE_DEFER_UNTIL_PERIOD_END'); end if;
  capacity:=saas_control.usage(tid);
  if exists(select from unnest(array['properties','staff','rooms','outlets']) k
    where coalesce((capacity->>k)::bigint,0)>(p.limits->>k)::bigint)
    or (l.business_type<>'restaurant' and p.capabilities->>'pms' is distinct from 'true')
    or (l.business_type<>'hotel' and p.capabilities->>'pos' is distinct from 'true')
    then perform saas_control.fail('TASK8_PLAN_BELOW_USAGE'); end if;
  tax:=floor((p.amount_minor::numeric*p.tax_bps+5000)/10000)::bigint;
  if (entry->>'amountMinor')::bigint<>p.amount_minor+tax then perform saas_control.fail('TASK8_RECEIPT_INVALID');end if;
  digest:=encode(sha256(convert_to(ref,'UTF8')),'hex');
  -- Preserve unused time. Never change plan capabilities early or backdate a lapsed term.
  beginning:=greatest(s.period_ends_at,t);
  ending:=beginning+case when p.billing_interval='year' then interval '1 year' else interval '1 month' end;
  insert into saas_control.contracts(tenant_id,plan_version_id,snapshot,mode,starts_at,ends_at,created_by)
    values(tid,p.id,saas_control.plan_projection(p),'paid',beginning,ending,actor) returning * into c;
  insert into saas_control.invoices(id,number,tenant_id,contract_id,period_key,period_start,period_end,
    amount_minor,tax_minor,total_minor,currency,snapshot,created_by)
  values(doc,'SH-'||doc::text,tid,c.id,'initial',beginning,ending,p.amount_minor,tax,p.amount_minor+tax,
    'INR',c.snapshot||jsonb_build_object('contractId',c.id,'periodStart',beginning,'periodEnd',ending,
      'previousContractId',previous.id,'taxRule','configured_basis_points_half_up','documentMode','private_offline',
      'receiptDigest',digest,'referenceEnd',right(ref,4),'method',entry->>'method','reason',entry->>'reason'),actor)
    returning * into inv;
  update saas_control.subscriptions set contract_id=c.id,status='paid_active',trial_ends_at=null,
    period_ends_at=ending,grace_ends_at=ending+make_interval(days=>p.grace_days),cancelled_at=null,updated_at=t
    where tenant_id=tid;
  update saas_control.tenant_lifecycle set release_reviewed=false,revision=revision+1,updated_at=t where tenant_id=tid;
  return jsonb_build_object('tenantId',tid,'contractId',c.id,'invoiceId',inv.id,'number',inv.number,
    'totalMinor',inv.total_minor,'method',entry->>'method','periodStart',beginning,'periodEndsAt',ending,'customerCharged',false);
end $term$;
revoke all on function saas_control.record_private_term(uuid,bigint,jsonb) from public,anon,authenticated,service_role,app_tenant_runtime;
do $patch$
declare def text; original text; revised text;
begin
  foreach original in array array[
    'saas_control.commercial_window_allowed(text,timestamptz,timestamptz,timestamptz)',
    'saas_control.save_operational_flags(uuid,bigint,uuid,bigint,jsonb)']
  loop
    def:=pg_get_functiondef(original::regprocedure);
    if position($p$'trialing','test_active','complimentary'$p$ in def)=0 then raise exception 'Unexpected access rule';end if;
    execute replace(def,$p$'trialing','test_active','complimentary'$p$,$p$'trialing','test_active','complimentary','paid_active'$p$);
  end loop;

  def:=pg_get_functiondef('saas_control.execute(uuid,bigint,text,jsonb,text,text)'::regprocedure);
  original:=$p$when 'subscriptions.assign','subscriptions.change' then$p$;
  if position(original in def)=0 then raise exception 'Unexpected subscription handler'; end if;
  def:=replace(def,original,original||$p$
    if operation='subscriptions.change' and payload->>'mode'='offline' then
      perform saas_control.authorize(session_uuid,session_version,'invoices.create',tid);
      perform saas_control.authorize(session_uuid,session_version,'payments.record',tid);
      result:=saas_control.record_private_term(tid,actor,payload);
    else$p$);
  def:=replace(def,$p$when 'subscriptions.cancel' then$p$,$p$end if;
  when 'subscriptions.cancel' then$p$);
  def:=replace(def,$p$'invoices.credit','domains.verify','onboarding.save'$p$,$p$'invoices.credit','onboarding.save'$p$);
  def:=replace(def,$p$or (operation='subscriptions.change' and payload->>'mode'='paid')$p$,$p$or (operation='domains.verify' and payload->'simulation' is distinct from 'false'::jsonb)
      or (operation='subscriptions.change' and payload->>'mode' is distinct from 'offline')$p$);
  def:=replace(def,$p$'currency',i.currency,'createdAt',i.created_at$p$,$p$'currency',i.currency,'createdAt',i.created_at,
    'documentMode',i.snapshot->'documentMode','method',i.snapshot->'method','referenceEnd',i.snapshot->'referenceEnd',
    'periodStart',i.period_start,'periodEnd',i.period_end$p$);
  def:=replace(def,$p$'state',d.state,'tlsReady',false$p$,$p$'state',d.state,'tlsReady',d.tls_ready,'ownershipCheckedAt',d.ownership_checked_at$p$);
  original:=$p$when 'domains.verify' then$p$;
  def:=replace(def,original,original||$p$
    if payload->'simulation'='false'::jsonb then
      perform saas_control.shape(payload,array['tenantId','domainId','simulation','evidenceDigest']);
      update saas_control.domains set ownership_checked_at=clock_timestamp()
        where tenant_id=tid and property_id=pid and id=(payload->>'domainId')::uuid
          and state<>'revoked' and challenge_digest=payload->>'evidenceDigest' returning * into dom;
      if not found then perform saas_control.fail('TASK8_DNS_REQUIRED');end if;
      result:=jsonb_build_object('domainId',dom.id,'ownershipVerified',true,'tlsReady',dom.tls_ready,'publicRoutingChanged',false);
    else$p$);
  original:=$p$'ownershipVerified',false,'tlsReady',false,'publicRoutingChanged',false);$p$;
  def:=replace(def,original,original||' end if;');
  if position('record_private_term' in def)=0 or position('ownershipCheckedAt' in def)=0 or
    position('referenceEnd' in def)=0 or position('TASK8_CLIENT_RESTRICTED' in def)=0 then raise exception 'Control plane drift';end if;
  execute def;

  def:=pg_get_functiondef('saas_control.release_details(uuid,bigint)'::regprocedure);
  def:=replace(def,$p$'publicEnabled',coalesce$p$,$p$'releaseDomain',l.release_domain,'orderingRequested',l.release_ordering,
    'ownershipFresh',exists(select from saas_control.domains d where d.id=l.release_domain and d.tenant_id=tid and d.property_id=pid
      and d.state<>'revoked' and d.ownership_checked_at>now()-interval '24 hours'),
    'publicEnabled',coalesce$p$);
  if position('orderingRequested' in def)=0 then raise exception 'Release projection drift';end if;
  execute def;

  def:=pg_get_functiondef('saas_control.change_release(uuid,bigint,uuid,bigint,jsonb)'::regprocedure);
  original:=$p$perform saas_control.shape(change,array['action','propertyId'],array['site','allow','rules']);$p$;
  revised:=$p$if act='channels' then
    perform saas_control.shape(change,array['action','propertyId','domainId','ordering']);
    if change->>'propertyId' is distinct from pid::text or jsonb_typeof(change->'ordering') is distinct from 'boolean'
      or not exists(select from public.hotels h where h.id=pid and h.tenant_id=tid and h.is_active=false)
      or not exists(select from saas_control.domains d where d.id=(change->>'domainId')::uuid
        and d.tenant_id=tid and d.property_id=pid and d.state<>'revoked')
      then perform saas_control.fail('TASK8_DOMAIN_REQUIRED');end if;
    snap:=saas_control.release_details(tid,pid);
    if snap->>'website' is distinct from 'true' or (change->'ordering'='true'::jsonb and snap->>'food' is distinct from 'true')
      then perform saas_control.fail('TASK8_READINESS_REQUIRED');end if;
    update saas_control.tenant_lifecycle set release_ordering=(change->>'ordering')::boolean,
      release_domain=(change->>'domainId')::uuid,release_reviewed=false where tenant_id=tid and property_id=pid;
    return;
  end if;
  $p$||original;
  def:=replace(def,original,revised);
  def:=replace(def,$p$if snap->>'publicEnabled' is distinct from 'true'$p$,$p$if snap->>'publicEnabled' is distinct from 'true'
      or snap->>'ownershipFresh' is distinct from 'true'
      or not exists(select from saas_control.domains d where d.id=(snap->>'releaseDomain')::uuid and d.tenant_id=tid and d.property_id=pid and d.tls_ready)
      or not exists(select from public.hotel_ordering_settings f where f.property_id=pid and f.tenant_id=tid and f.customer_ordering_enabled=(snap->>'orderingRequested')::boolean)$p$);
  if position('orderingRequested' in def)=0 or position('release_ordering' in def)=0 then raise exception 'Unexpected site handler';end if;
  execute def;
end $patch$;
reset role;
revoke saas_control_owner from postgres granted by postgres restrict;
