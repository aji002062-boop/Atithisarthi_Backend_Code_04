-- LOCAL SYNTHETIC CANDIDATE ONLY. Not an issued migration or Supabase installer.
-- Additive provider TEST canonical invoice/paid-through projection. All gates OFF.
-- Accepted schemas, routines, mock constraints and immutable evidence stay intact.
begin;
set local lock_timeout='2s';
set local statement_timeout='30s';
set local search_path=pg_catalog;
do $guard$
begin
 if current_database() !~ '^task8_disposable_provider_[0-9]+_[0-9a-f]+$'
 or current_setting('app.task8_disposable',true) is distinct from 'task8_synthetic_only'
 or current_user<>'postgres' or not exists(select from pg_catalog.pg_roles where rolname=current_user and rolsuper)
 or to_regnamespace('saas_billing_projection_test') is not null
 or to_regprocedure('saas_billing_test.reconcile_finish(uuid,uuid,text,jsonb)') is null
 or to_regprocedure('saas_control.authorize(uuid,bigint,text,uuid)') is null
 or not exists(select from pg_catalog.pg_roles where rolname='saas_control_owner' and not rolcanlogin and not rolinherit
  and not rolsuper and not rolbypassrls and not rolcreatedb and not rolcreaterole and not rolreplication)
 then raise exception 'TASK8_PROVIDER_PROJECTION_LOCAL_SYNTHETIC_DATABASE_REQUIRED';end if;
end $guard$;

create schema saas_billing_projection_test;
revoke all on schema saas_billing_projection_test from public,anon,authenticated,service_role,app_tenant_runtime;

create table saas_billing_projection_test.settings(
 singleton boolean primary key default true check(singleton),
 enabled boolean not null default false,
 mode text not null default 'test' check(mode='test'),
 production_activation boolean not null default false check(not production_activation)
);
insert into saas_billing_projection_test.settings(singleton)values(true);
create table saas_billing_projection_test.proofs(
 token_digest text primary key check(token_digest ~ '^[a-f0-9]{64}$'),
 session_id uuid not null references public.auth_sessions(id),
 session_version bigint not null check(session_version>0),
 actor_id bigint not null references public.admin_users(id),
 payload_digest text not null check(payload_digest ~ '^[a-f0-9]{64}$'),
 expires_at timestamptz not null,
 consumed_at timestamptz
);
create table saas_billing_projection_test.schedules(
 id uuid primary key default gen_random_uuid(),
 tenant_id uuid not null,
 contract_id uuid not null,
 intent_id uuid not null unique references saas_billing_test.intents(id),
 account_id text not null,
 provider_subscription_id text not null,
 policy text not null check(policy='CONTRACT_UTC_ORIGINAL_ANCHOR_V1'),
 anchor_at timestamptz not null,
 initial_end_at timestamptz not null check(initial_end_at>anchor_at),
 clock_offset interval not null check(abs(extract(epoch from clock_offset))<=1),
 billing_interval text not null check(billing_interval in('month','year')),
 total_count integer not null check(total_count between 1 and 1000),
 amount_minor bigint not null check(amount_minor between 0 and 1000000000000),
 tax_minor bigint not null check(tax_minor between 0 and 1000000000000),
 total_minor bigint not null check(total_minor=amount_minor+tax_minor and total_minor between 100 and 4294967295),
 currency text not null check(currency='INR'),
 grace_days integer not null check(grace_days between 0 and 90),
 contract_snapshot jsonb not null check(jsonb_typeof(contract_snapshot)='object'),
 terms_digest text not null check(terms_digest ~ '^[a-f0-9]{64}$'),
 actor_id bigint not null references public.admin_users(id),
 idempotency_key text not null check(idempotency_key ~ '^[A-Za-z0-9._:-]{8,120}$'),
 payload_digest text not null check(payload_digest ~ '^[a-f0-9]{64}$'),
 reason text not null check(length(btrim(reason))between 8 and 500),
 created_at timestamptz not null default clock_timestamp(),
 unique(actor_id,idempotency_key),unique(tenant_id,contract_id),unique(tenant_id,id),
 foreign key(tenant_id,contract_id)references saas_control.contracts(tenant_id,id)
);
-- This is immutable fetched financial evidence, not another invoice ledger.
-- Full canonical instants belong to periods; these are provider epoch seconds.
create table saas_billing_projection_test.captures(
 id uuid primary key default gen_random_uuid(),
 event_id uuid not null unique references saas_billing_test.inbox(id),
 evidence_id uuid not null unique references saas_billing_test.evidence(id),
 tenant_id uuid not null,
 contract_id uuid not null,
 intent_id uuid not null references saas_billing_test.intents(id),
 account_id text not null,
 provider_subscription_id text not null,
 provider_payment_id text not null,
 provider_invoice_id text not null,
 billing_start_epoch bigint not null check(billing_start_epoch>=0),
 billing_end_epoch bigint not null check(billing_end_epoch>billing_start_epoch),
 amount_minor bigint not null check(amount_minor>0),
 currency text not null check(currency='INR'),
 financial_digest text not null check(financial_digest ~ '^[a-f0-9]{64}$'),
 evidence_digest text not null check(evidence_digest ~ '^[a-f0-9]{64}$'),
 created_at timestamptz not null default clock_timestamp(),
 unique(account_id,provider_payment_id),unique(account_id,provider_invoice_id),
 foreign key(tenant_id,contract_id)references saas_control.contracts(tenant_id,id)
);
create table saas_billing_projection_test.periods(
 id uuid primary key default gen_random_uuid(),
 schedule_id uuid not null references saas_billing_projection_test.schedules(id),
 capture_id uuid not null unique references saas_billing_projection_test.captures(id),
 canonical_invoice_id uuid not null unique references saas_control.invoices(id),
 cycle_index integer not null check(cycle_index between 0 and 999),
 period_start timestamptz not null,
 period_end timestamptz not null check(period_end>period_start),
 created_at timestamptz not null default clock_timestamp(),
 unique(schedule_id,cycle_index),unique(schedule_id,period_start),unique(schedule_id,period_end)
);
create table saas_billing_projection_test.holds(
 id uuid primary key default gen_random_uuid(),
 event_id uuid not null unique references saas_billing_test.inbox(id),
 tenant_id uuid not null,
 contract_id uuid not null,
 capture_id uuid references saas_billing_projection_test.captures(id),
 reason_code text not null check(reason_code ~ '^TASK8_PROVIDER_PROJECTION_[A-Z_]{1,80}$'),
 evidence_digest text not null check(evidence_digest ~ '^[a-f0-9]{64}$'),
 created_at timestamptz not null default clock_timestamp(),
 foreign key(tenant_id,contract_id)references saas_control.contracts(tenant_id,id)
);
create table saas_billing_projection_test.audit(
 id uuid primary key default gen_random_uuid(),
 tenant_id uuid not null,
 contract_id uuid not null,
 schedule_id uuid references saas_billing_projection_test.schedules(id),
 event_id uuid references saas_billing_test.inbox(id),
 capture_id uuid references saas_billing_projection_test.captures(id),
 actor_id bigint references public.admin_users(id),
 action text not null check(action in('schedule.approved','capture.recorded','projection.invoice','projection.held','projection.duplicate','rights.advanced')),
 reason_code text check(reason_code ~ '^TASK8_PROVIDER_PROJECTION_[A-Z_]{1,80}$'),
 paid_through timestamptz,
 created_at timestamptz not null default clock_timestamp(),
 foreign key(tenant_id,contract_id)references saas_control.contracts(tenant_id,id)
);
create index projection_period_schedule on saas_billing_projection_test.periods(schedule_id,cycle_index);
create index projection_hold_contract on saas_billing_projection_test.holds(tenant_id,contract_id);
create index projection_audit_contract on saas_billing_projection_test.audit(tenant_id,contract_id,action);

create function saas_billing_projection_test.fail(p_code text)returns void language plpgsql set search_path=pg_catalog as $$
begin raise exception using message=p_code,errcode='P0001';end$$;
create function saas_billing_projection_test.gate()returns void language plpgsql set search_path=pg_catalog as $$
begin
 perform saas_billing_test.gate();
 if not exists(select from saas_billing_projection_test.settings where singleton and enabled and mode='test'and not production_activation)
 then perform saas_billing_projection_test.fail('TASK8_PROVIDER_PROJECTION_DISABLED');end if;
end$$;
create function saas_billing_projection_test.boundary(p_anchor timestamptz,p_interval text,p_index integer)
returns timestamptz language plpgsql immutable set search_path=pg_catalog as $$
begin
 if p_anchor is null or not isfinite(p_anchor)or p_interval is null or p_interval not in('month','year')or p_index is null or p_index not between 0 and 1000
 then perform saas_billing_projection_test.fail('TASK8_PROVIDER_PROJECTION_SCHEDULE_INVALID');end if;
 -- Derive every boundary from the ORIGINAL UTC anchor; never add to a clamped prior month.
 return ((p_anchor at time zone 'UTC')+case when p_interval='month'then make_interval(months=>p_index)else make_interval(years=>p_index)end)at time zone 'UTC';
end$$;
create function saas_billing_projection_test.schedule_boundary(p_schedule saas_billing_projection_test.schedules,p_index integer)
returns timestamptz language plpgsql immutable set search_path=pg_catalog as $$
begin
 if p_index=0 then return p_schedule.anchor_at;end if;
 return saas_billing_projection_test.boundary(p_schedule.anchor_at,p_schedule.billing_interval,p_index)+p_schedule.clock_offset;
end$$;
create function saas_billing_projection_test.invoice_snapshot_matches(p_snapshot jsonb,p_expected jsonb,p_start timestamptz,p_end timestamptz)
returns boolean language plpgsql set search_path=pg_catalog as $$
begin
 if (p_snapshot-array['periodStart','periodEnd'])is distinct from(p_expected-array['periodStart','periodEnd'])
 or jsonb_typeof(p_snapshot->'periodStart')is distinct from'string'or jsonb_typeof(p_snapshot->'periodEnd')is distinct from'string'
 or p_snapshot->>'periodStart'!~'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$'
 or p_snapshot->>'periodEnd'!~'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$'
 then return false;end if;
 return(p_snapshot->>'periodStart')::timestamptz=p_start and(p_snapshot->>'periodEnd')::timestamptz=p_end;
exception when invalid_datetime_format or datetime_field_overflow then return false;
end$$;
create function saas_billing_projection_test.valid_schedule_payload(p_payload jsonb)returns void language plpgsql set search_path=pg_catalog as $$
begin
 perform saas_billing_test.shape(p_payload,array['tenantId','intentId','policy','reason']);
 if exists(select from unnest(array['tenantId','intentId','policy','reason'])k where jsonb_typeof(p_payload->k)is distinct from'string')
 or p_payload->>'tenantId'!~'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
 or p_payload->>'intentId'!~'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
 or p_payload->>'policy'is distinct from'CONTRACT_UTC_ORIGINAL_ANCHOR_V1'
 or length(btrim(p_payload->>'reason'))not between 8 and 500
 then perform saas_billing_projection_test.fail('TASK8_PROVIDER_PROJECTION_SCHEDULE_INVALID');end if;
end$$;
create function saas_billing_projection_test.issue_schedule_stepup(p_session uuid,p_version bigint,p_payload jsonb)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_actor bigint;v_token text;v_until timestamptz;
begin
 perform saas_billing_projection_test.gate();perform saas_billing_projection_test.valid_schedule_payload(p_payload);
 v_actor:=saas_control.authorize(p_session,p_version,'provider_test.schedule',(p_payload->>'tenantId')::uuid);
 -- Only the authenticated server calls this after same-principal password verification.
 v_token:=encode(sha256(convert_to(gen_random_uuid()::text||gen_random_uuid()::text,'UTF8')),'hex');v_until:=clock_timestamp()+interval'5 minutes';
 insert into saas_billing_projection_test.proofs(token_digest,session_id,session_version,actor_id,payload_digest,expires_at)
 values(encode(sha256(convert_to(v_token,'UTF8')),'hex'),p_session,p_version,v_actor,saas_control.digest(p_payload),v_until);
 return jsonb_build_object('token',v_token,'expiresAt',v_until);
end$$;
create function saas_billing_projection_test.approve_schedule(p_session uuid,p_version bigint,p_payload jsonb,p_key text,p_proof text)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_actor bigint;v_tenant uuid;v_digest text;v_i saas_billing_test.intents;v_c saas_control.contracts;v_s saas_control.subscriptions;
 v_old saas_billing_projection_test.schedules;v_amount bigint;v_tax bigint;v_grace integer;v_offset interval;
begin
 perform saas_billing_projection_test.gate();perform saas_billing_projection_test.valid_schedule_payload(p_payload);
 v_tenant:=(p_payload->>'tenantId')::uuid;v_actor:=saas_control.authorize(p_session,p_version,'provider_test.schedule',v_tenant);v_digest:=saas_control.digest(p_payload);
 if p_key is null or p_key!~'^[A-Za-z0-9._:-]{8,120}$'then perform saas_billing_projection_test.fail('TASK8_PROVIDER_PROJECTION_IDEMPOTENCY_REQUIRED');end if;
 perform pg_advisory_xact_lock(hashtextextended('task8-projection-approval:'||v_actor::text||':'||p_key,0));
 select * into v_old from saas_billing_projection_test.schedules where actor_id=v_actor and idempotency_key=p_key;
 if found then
  if v_old.payload_digest<>v_digest then perform saas_billing_projection_test.fail('TASK8_PROVIDER_PROJECTION_IDEMPOTENCY_CONFLICT');end if;
  return jsonb_build_object('scheduleId',v_old.id,'intentId',v_old.intent_id,'policy',v_old.policy,'mode','test','duplicate',true);
 end if;
 perform 1 from saas_control.tenant_lifecycle where tenant_id=v_tenant for update;
 select * into v_s from saas_control.subscriptions where tenant_id=v_tenant for update;
 select * into v_i from saas_billing_test.intents where id=(p_payload->>'intentId')::uuid and tenant_id=v_tenant and operation='initiate'and state='bound';
 if not found or v_s.contract_id is distinct from v_i.contract_id or v_s.cancelled_at is not null or v_s.status not in('pending_payment','test_active')
 then perform saas_billing_projection_test.fail('TASK8_PROVIDER_PROJECTION_CONTRACT_MISMATCH');end if;
 select * into v_c from saas_control.contracts where tenant_id=v_tenant and id=v_i.contract_id and mode='paid';
 if not found or not isfinite(v_c.starts_at)or not isfinite(v_c.ends_at)
 or (v_i.terms-array['totalMinor','totalCount','quantity'])is distinct from v_c.snapshot
 or v_c.snapshot->>'currency'is distinct from'INR'or v_c.snapshot->>'taxReviewed'is distinct from'true'
 or v_c.snapshot->>'interval'not in('month','year')
 or abs(extract(epoch from(v_c.ends_at-saas_billing_projection_test.boundary(v_c.starts_at,v_c.snapshot->>'interval',1))))>1
 or(v_c.snapshot->>'interval'='year'and v_i.total_count>100)
 or not exists(select from saas_billing_test.bindings where id=v_i.binding_id and account_id=v_i.account_id and enabled)
 then perform saas_billing_projection_test.fail('TASK8_PROVIDER_PROJECTION_SCHEDULE_INVALID');end if;
 v_offset:=v_c.ends_at-saas_billing_projection_test.boundary(v_c.starts_at,v_c.snapshot->>'interval',1);
 if exists(select from saas_control.payment_evidence pe join saas_control.invoices inv on inv.id=pe.invoice_id
  where inv.tenant_id=v_tenant and inv.contract_id=v_c.id and pe.status='captured')
 then perform saas_billing_projection_test.fail('TASK8_PROVIDER_PROJECTION_MOCK_CAPTURE_CONFLICT');end if;
 v_amount:=(v_c.snapshot->>'amountMinor')::bigint;
 v_tax:=floor((v_amount::numeric*(v_c.snapshot->>'taxBps')::numeric+5000)/10000)::bigint;v_grace:=(v_c.snapshot->>'graceDays')::integer;
 if v_amount+v_tax is distinct from(v_i.terms->>'totalMinor')::bigint
 or v_i.total_count is distinct from(v_i.terms->>'totalCount')::integer
 or v_i.terms->>'quantity'is distinct from'1'or v_i.terms_digest is distinct from saas_control.digest(v_i.terms)
 then perform saas_billing_projection_test.fail('TASK8_PROVIDER_PROJECTION_TERMS_MISMATCH');end if;
 update saas_billing_projection_test.proofs set consumed_at=clock_timestamp()
 where token_digest=encode(sha256(convert_to(coalesce(p_proof,''),'UTF8')),'hex')and session_id=p_session and session_version=p_version
 and actor_id=v_actor and payload_digest=v_digest and consumed_at is null and expires_at>clock_timestamp();
 if not found then perform saas_billing_projection_test.fail('TASK8_PROVIDER_PROJECTION_STEPUP_INVALID');end if;
 if exists(select from saas_billing_projection_test.schedules where intent_id=v_i.id or(tenant_id=v_tenant and contract_id=v_c.id))
 then perform saas_billing_projection_test.fail('TASK8_PROVIDER_PROJECTION_SCHEDULE_EXISTS');end if;
 insert into saas_billing_projection_test.schedules(tenant_id,contract_id,intent_id,account_id,provider_subscription_id,policy,anchor_at,initial_end_at,clock_offset,billing_interval,total_count,
  amount_minor,tax_minor,total_minor,currency,grace_days,contract_snapshot,terms_digest,actor_id,idempotency_key,payload_digest,reason)
 values(v_tenant,v_c.id,v_i.id,v_i.account_id,v_i.provider_subscription_id,p_payload->>'policy',v_c.starts_at,v_c.ends_at,v_offset,v_c.snapshot->>'interval',v_i.total_count,
  v_amount,v_tax,v_amount+v_tax,'INR',v_grace,v_c.snapshot,v_i.terms_digest,v_actor,p_key,v_digest,p_payload->>'reason')returning * into v_old;
 insert into saas_billing_projection_test.audit(tenant_id,contract_id,schedule_id,actor_id,action)values(v_tenant,v_c.id,v_old.id,v_actor,'schedule.approved');
 return jsonb_build_object('scheduleId',v_old.id,'intentId',v_old.intent_id,'policy',v_old.policy,'mode','test','duplicate',false);
end$$;

create function saas_billing_projection_test.hold(p_event uuid,p_tenant uuid,p_contract uuid,p_capture uuid,p_reason text,p_digest text)returns void
language plpgsql set search_path=pg_catalog as $$
begin
 insert into saas_billing_projection_test.holds(event_id,tenant_id,contract_id,capture_id,reason_code,evidence_digest)
 values(p_event,p_tenant,p_contract,p_capture,p_reason,p_digest);
 insert into saas_billing_projection_test.audit(tenant_id,contract_id,event_id,capture_id,action,reason_code)
 values(p_tenant,p_contract,p_event,p_capture,'projection.held',p_reason);
end$$;

create function saas_billing_projection_test.reconcile_and_project(p_event uuid,p_fence uuid,p_evidence jsonb)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_e saas_billing_test.inbox;v_i saas_billing_test.intents;v_l saas_control.tenant_lifecycle;v_sub saas_control.subscriptions;
 v_schedule saas_billing_projection_test.schedules;v_capture saas_billing_projection_test.captures;v_prior saas_billing_projection_test.captures;
 v_invoice saas_control.invoices;v_financial jsonb;v_financial_digest text;v_evidence_digest text;v_result jsonb;v_expected jsonb;
 v_reason text;v_error text;v_start_epoch bigint;v_end_epoch bigint;v_n integer;v_cycle integer;v_covered integer:=0;
 v_start timestamptz;v_end timestamptz;v_paid timestamptz;v_changed boolean:=false;v_new_id uuid;v_period_key text;
begin
 perform saas_billing_projection_test.gate();
 select * into v_e from saas_billing_test.inbox where id=p_event;
 if not found then perform saas_billing_projection_test.fail('TASK8_PROVIDER_PROJECTION_EVENT_NOT_FOUND');end if;
 select * into v_i from saas_billing_test.intents where id=v_e.intent_id and operation='initiate'and state='bound';
 if not found then perform saas_billing_projection_test.fail('TASK8_PROVIDER_PROJECTION_CONTRACT_MISMATCH');end if;
 -- Match canonical mutation ordering: lifecycle, subscription, inbox, financial identities.
 select * into v_l from saas_control.tenant_lifecycle where tenant_id=v_i.tenant_id for update;
 -- A lock alone does not refresh a repeatable-read snapshot. Advance the physical
 -- tuple (without changing wizard revision or values), including held future
 -- captures, so a stale concurrent projection gets 40001 and safely retries.
 update saas_control.tenant_lifecycle set updated_at=updated_at where tenant_id=v_i.tenant_id returning * into v_l;
 select * into v_sub from saas_control.subscriptions where tenant_id=v_i.tenant_id for update;
 select * into v_e from saas_billing_test.inbox where id=p_event for update;
 if v_e.state<>'processing'or v_e.fence is distinct from p_fence or v_e.lease_until is null or v_e.lease_until<=clock_timestamp()
 then perform saas_billing_projection_test.fail('TASK8_PROVIDER_PROJECTION_LEASE_STALE');end if;
 v_evidence_digest:=saas_control.digest(p_evidence);
 -- Existing validators remain authoritative; their subtransaction cannot partly commit.
 begin
  v_result:=saas_billing_test.reconcile_finish(p_event,p_fence,'reconciled',p_evidence);
 exception when sqlstate 'P0001' then
  get stacked diagnostics v_error=MESSAGE_TEXT;
  if v_error not in('TASK8_PROVIDER_ENTITY_MISMATCH','TASK8_PROVIDER_CAPTURE_MISMATCH','TASK8_PROVIDER_SUBSCRIPTION_INVALID',
   'TASK8_PROVIDER_PAYMENT_INVALID','TASK8_PROVIDER_INVALID_FIELDS','TASK8_PROVIDER_CAPTURE_CONFLICT','TASK8_PROVIDER_METADATA_ONLY_EVENT_REQUIRED')then raise;end if;
  v_result:=saas_billing_test.reconcile_finish(p_event,p_fence,'quarantine',jsonb_build_object('code','TASK8_PROVIDER_PROJECTION_ENTITY_MISMATCH'));
  perform saas_billing_projection_test.hold(p_event,v_i.tenant_id,v_i.contract_id,null,'TASK8_PROVIDER_PROJECTION_ENTITY_MISMATCH',v_evidence_digest);
  return v_result||jsonb_build_object('projectionState','held','canonicalInvoiceProjected',false,'entitlementsChanged',false,
   'reasonCode','TASK8_PROVIDER_PROJECTION_ENTITY_MISMATCH');
 end;
 if v_e.event_type<>'subscription.charged'then
  return v_result||jsonb_build_object('projectionState','metadata','canonicalInvoiceProjected',false,'entitlementsChanged',false);
 end if;
 v_start_epoch:=(p_evidence#>>'{invoice,billingStart}')::bigint;v_end_epoch:=(p_evidence#>>'{invoice,billingEnd}')::bigint;
 v_financial:=jsonb_build_object('accountId',v_e.account_id,'intentId',v_i.id,'contractId',v_i.contract_id,
  'subscriptionId',p_evidence#>>'{invoice,subscriptionId}','paymentId',p_evidence#>>'{payment,id}','invoiceId',p_evidence#>>'{invoice,id}',
  'billingStart',v_start_epoch,'billingEnd',v_end_epoch,'amountMinor',(p_evidence#>>'{invoice,amountMinor}')::bigint,
  'currency',p_evidence#>>'{invoice,currency}','termsDigest',v_i.terms_digest);
 v_financial_digest:=saas_control.digest(v_financial);
 perform pg_advisory_xact_lock(hashtextextended('task8-projection-payment:'||v_e.account_id||':'||(p_evidence#>>'{payment,id}'),0));
 perform pg_advisory_xact_lock(hashtextextended('task8-projection-invoice:'||v_e.account_id||':'||(p_evidence#>>'{invoice,id}'),0));
 select * into v_prior from saas_billing_projection_test.captures where account_id=v_e.account_id
  and(provider_payment_id=p_evidence#>>'{payment,id}'or provider_invoice_id=p_evidence#>>'{invoice,id}')order by id limit 1;
 if found then
  if v_prior.financial_digest is distinct from v_financial_digest then
   perform saas_billing_projection_test.hold(p_event,v_i.tenant_id,v_i.contract_id,v_prior.id,'TASK8_PROVIDER_PROJECTION_IDENTITY_CONFLICT',v_evidence_digest);
   return v_result||jsonb_build_object('projectionState','held','canonicalInvoiceProjected',false,'entitlementsChanged',false,
    'reasonCode','TASK8_PROVIDER_PROJECTION_IDENTITY_CONFLICT');
  end if;
  select inv.* into v_invoice from saas_billing_projection_test.periods p join saas_control.invoices inv on inv.id=p.canonical_invoice_id where p.capture_id=v_prior.id;
  insert into saas_billing_projection_test.audit(tenant_id,contract_id,event_id,capture_id,action)values(v_i.tenant_id,v_i.contract_id,p_event,v_prior.id,'projection.duplicate');
  return v_result||jsonb_build_object('projectionState','duplicate','duplicate',true,'canonicalInvoiceProjected',v_invoice.id is not null,'entitlementsChanged',false)
   ||case when v_invoice.id is not null then jsonb_build_object('invoiceId',v_invoice.id)else'{}'::jsonb end;
 end if;
 if v_result->>'state'='ignored'then
  -- Old evidence did not retain invoice periods. A later replay cannot manufacture them.
  perform saas_billing_projection_test.hold(p_event,v_i.tenant_id,v_i.contract_id,null,'TASK8_PROVIDER_PROJECTION_LEGACY_EVIDENCE_UNBOUND',v_evidence_digest);
  return v_result||jsonb_build_object('projectionState','held','canonicalInvoiceProjected',false,'entitlementsChanged',false,
   'reasonCode','TASK8_PROVIDER_PROJECTION_LEGACY_EVIDENCE_UNBOUND');
 end if;
 insert into saas_billing_projection_test.captures(event_id,evidence_id,tenant_id,contract_id,intent_id,account_id,provider_subscription_id,
  provider_payment_id,provider_invoice_id,billing_start_epoch,billing_end_epoch,amount_minor,currency,financial_digest,evidence_digest)
 select p_event,e.id,v_i.tenant_id,v_i.contract_id,v_i.id,v_e.account_id,v_e.provider_subscription_id,
  p_evidence#>>'{payment,id}',p_evidence#>>'{invoice,id}',v_start_epoch,v_end_epoch,(p_evidence#>>'{invoice,amountMinor}')::bigint,
  p_evidence#>>'{invoice,currency}',v_financial_digest,v_evidence_digest from saas_billing_test.evidence e where e.inbox_id=p_event and e.captured returning * into v_capture;
 if not found then perform saas_billing_projection_test.fail('TASK8_PROVIDER_PROJECTION_EVIDENCE_REQUIRED');end if;
 insert into saas_billing_projection_test.audit(tenant_id,contract_id,event_id,capture_id,action)values(v_i.tenant_id,v_i.contract_id,p_event,v_capture.id,'capture.recorded');
 select * into v_schedule from saas_billing_projection_test.schedules where intent_id=v_i.id;
 if not found then v_reason:='TASK8_PROVIDER_PROJECTION_SCHEDULE_REQUIRED';
 elsif v_schedule.account_id is distinct from v_e.account_id or v_schedule.provider_subscription_id is distinct from v_e.provider_subscription_id
  or v_schedule.terms_digest is distinct from v_i.terms_digest or v_schedule.total_minor is distinct from v_capture.amount_minor or v_schedule.currency is distinct from v_capture.currency
 then v_reason:='TASK8_PROVIDER_PROJECTION_TERMS_MISMATCH';
 else
  for v_n in 0..v_schedule.total_count-1 loop
   v_start:=saas_billing_projection_test.schedule_boundary(v_schedule,v_n);
   v_end:=saas_billing_projection_test.schedule_boundary(v_schedule,v_n+1);
   if floor(extract(epoch from v_start))::bigint=v_start_epoch and floor(extract(epoch from v_end))::bigint=v_end_epoch then v_cycle:=v_n;exit;end if;
  end loop;
  if v_cycle is null then v_reason:='TASK8_PROVIDER_PROJECTION_PERIOD_MISMATCH';end if;
 end if;
 if v_reason is not null then
  perform saas_billing_projection_test.hold(p_event,v_i.tenant_id,v_i.contract_id,v_capture.id,v_reason,v_evidence_digest);
  return v_result||jsonb_build_object('projectionState','held','canonicalInvoiceProjected',false,'entitlementsChanged',false,'reasonCode',v_reason);
 end if;
 if exists(select from saas_billing_projection_test.periods where schedule_id=v_schedule.id and cycle_index=v_cycle)then
  perform saas_billing_projection_test.hold(p_event,v_i.tenant_id,v_i.contract_id,v_capture.id,'TASK8_PROVIDER_PROJECTION_PERIOD_CAPTURE_CONFLICT',v_evidence_digest);
  return v_result||jsonb_build_object('projectionState','held','canonicalInvoiceProjected',false,'entitlementsChanged',false,
   'reasonCode','TASK8_PROVIDER_PROJECTION_PERIOD_CAPTURE_CONFLICT');
 end if;
 v_period_key:=case when v_cycle=0 then'initial'else'provider_cycle_'||v_cycle::text end;
 v_expected:=v_schedule.contract_snapshot||jsonb_build_object('contractId',v_i.contract_id,
  'periodStart',to_char(v_start at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
  'periodEnd',to_char(v_end at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
  'taxRule','configured_basis_points_half_up','documentMode','test');
 select * into v_invoice from saas_control.invoices where tenant_id=v_i.tenant_id and contract_id=v_i.contract_id and period_key=v_period_key for update;
 if found then
  if v_invoice.period_start is distinct from v_start or v_invoice.period_end is distinct from v_end
  or v_invoice.amount_minor is distinct from v_schedule.amount_minor or v_invoice.tax_minor is distinct from v_schedule.tax_minor
  or v_invoice.total_minor is distinct from v_schedule.total_minor or v_invoice.currency is distinct from v_schedule.currency
  or not saas_billing_projection_test.invoice_snapshot_matches(v_invoice.snapshot,v_expected,v_start,v_end)
  then v_reason:='TASK8_PROVIDER_PROJECTION_CANONICAL_INVOICE_CONFLICT';end if;
 end if;
 if exists(select from saas_control.invoices inv where inv.tenant_id=v_i.tenant_id and inv.contract_id=v_i.contract_id and inv.id is distinct from v_invoice.id
  and inv.period_start<v_end and inv.period_end>v_start)then v_reason:='TASK8_PROVIDER_PROJECTION_CANONICAL_PERIOD_OVERLAP';end if;
 if exists(select from saas_control.payment_evidence pe join saas_control.invoices inv on inv.id=pe.invoice_id
  where inv.tenant_id=v_i.tenant_id and inv.contract_id=v_i.contract_id and pe.status='captured')
 then v_reason:='TASK8_PROVIDER_PROJECTION_MOCK_CAPTURE_CONFLICT';end if;
 if v_reason is not null then
  perform saas_billing_projection_test.hold(p_event,v_i.tenant_id,v_i.contract_id,v_capture.id,v_reason,v_evidence_digest);
  return v_result||jsonb_build_object('projectionState','held','canonicalInvoiceProjected',false,'entitlementsChanged',false,'reasonCode',v_reason);
 end if;
 if v_invoice.id is null then
  v_new_id:=gen_random_uuid();
  insert into saas_control.invoices(id,number,tenant_id,contract_id,period_key,period_start,period_end,amount_minor,tax_minor,total_minor,currency,snapshot,created_by)
  values(v_new_id,'SAAS-TEST-'||v_new_id::text,v_i.tenant_id,v_i.contract_id,v_period_key,v_start,v_end,v_schedule.amount_minor,v_schedule.tax_minor,
   v_schedule.total_minor,v_schedule.currency,v_expected,v_schedule.actor_id)returning * into v_invoice;
 end if;
 insert into saas_billing_projection_test.periods(schedule_id,capture_id,canonical_invoice_id,cycle_index,period_start,period_end)
 values(v_schedule.id,v_capture.id,v_invoice.id,v_cycle,v_start,v_end);
 insert into saas_billing_projection_test.audit(tenant_id,contract_id,schedule_id,event_id,capture_id,action)
 values(v_i.tenant_id,v_i.contract_id,v_schedule.id,p_event,v_capture.id,'projection.invoice');
 -- Only the contiguous prefix beginning at cycle zero grants paid-through rights.
 for v_n in 0..v_schedule.total_count-1 loop
  exit when not exists(select from saas_billing_projection_test.periods where schedule_id=v_schedule.id and cycle_index=v_n);
  v_covered:=v_n+1;
 end loop;
 if v_covered>0 then v_paid:=saas_billing_projection_test.schedule_boundary(v_schedule,v_covered);end if;
 if v_sub.contract_id is distinct from v_i.contract_id or v_sub.cancelled_at is not null
 or v_sub.status not in('pending_payment','test_active')or v_l.state in('blocked','suspended','archived')
 then v_reason:='TASK8_PROVIDER_PROJECTION_RIGHTS_RESTRICTED';
 elsif v_paid is null or v_cycle>=v_covered then v_reason:='TASK8_PROVIDER_PROJECTION_COVERAGE_GAP';
 else
  update saas_control.subscriptions set status='test_active',period_ends_at=greatest(period_ends_at,v_paid),
   grace_ends_at=greatest(grace_ends_at,v_paid+make_interval(days=>v_schedule.grace_days)),updated_at=clock_timestamp()
  where tenant_id=v_i.tenant_id and contract_id=v_i.contract_id and cancelled_at is null and status in('pending_payment','test_active')
   and(status is distinct from'test_active'or period_ends_at<v_paid or grace_ends_at<v_paid+make_interval(days=>v_schedule.grace_days));
  v_changed:=found;
  if v_changed then
   insert into saas_billing_projection_test.audit(tenant_id,contract_id,schedule_id,event_id,capture_id,action,paid_through)
   values(v_i.tenant_id,v_i.contract_id,v_schedule.id,p_event,v_capture.id,'rights.advanced',greatest(v_sub.period_ends_at,v_paid));
  end if;
 end if;
 if v_reason is not null then perform saas_billing_projection_test.hold(p_event,v_i.tenant_id,v_i.contract_id,v_capture.id,v_reason,v_evidence_digest);end if;
 return v_result||jsonb_build_object('projectionState',case when v_reason is null then'projected'else'held'end,
  'canonicalInvoiceProjected',true,'entitlementsChanged',v_changed,'invoiceId',v_invoice.id,
  'paidThrough',case when v_reason is null then greatest(v_sub.period_ends_at,v_paid)else null end)
  ||case when v_reason is not null then jsonb_build_object('reasonCode',v_reason)else'{}'::jsonb end;
end$$;

create function saas_billing_projection_test.read_projection(p_session uuid,p_version bigint,p_tenant uuid)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_actor bigint;v_contract uuid;v_paid timestamptz;v_projected integer;v_held integer;
begin
 perform saas_billing_projection_test.gate();
 if p_tenant is null then perform saas_billing_projection_test.fail('TASK8_PROVIDER_PROJECTION_TENANT_REQUIRED');end if;
 v_actor:=saas_control.authorize(p_session,p_version,'provider_test.projection.read',p_tenant);
 select contract_id into v_contract from saas_control.subscriptions where tenant_id=p_tenant;
 select max(paid_through)into v_paid from saas_billing_projection_test.audit where tenant_id=p_tenant and contract_id=v_contract and action='rights.advanced';
 select count(*)::integer into v_projected from saas_billing_projection_test.periods p join saas_billing_projection_test.schedules s on s.id=p.schedule_id
 where s.tenant_id=p_tenant and s.contract_id=v_contract;
 -- Historical holds remain explicit; no implicit release or customer-facing claim.
 select count(*)::integer into v_held from saas_billing_projection_test.holds where tenant_id=p_tenant and contract_id=v_contract;
 return jsonb_build_object('tenantId',p_tenant,'currentContractId',v_contract,'mode','test','billingSource','razorpay_test','paidThrough',v_paid,
  'projectedPeriods',v_projected,'heldPeriods',v_held,'productionBillingEnabled',false,'projectionEnabled',true);
end$$;

create function saas_billing_projection_test.immutable()returns trigger language plpgsql set search_path=pg_catalog as $$
begin perform saas_billing_projection_test.fail('TASK8_PROVIDER_PROJECTION_IMMUTABLE_RECORD');return null;end$$;
create trigger immutable_projection_schedule before update or delete on saas_billing_projection_test.schedules for each row execute function saas_billing_projection_test.immutable();
create trigger immutable_projection_capture before update or delete on saas_billing_projection_test.captures for each row execute function saas_billing_projection_test.immutable();
create trigger immutable_projection_period before update or delete on saas_billing_projection_test.periods for each row execute function saas_billing_projection_test.immutable();
create trigger immutable_projection_hold before update or delete on saas_billing_projection_test.holds for each row execute function saas_billing_projection_test.immutable();
create trigger immutable_projection_audit before update or delete on saas_billing_projection_test.audit for each row execute function saas_billing_projection_test.immutable();
do $ownership$
declare r record;
begin
 for r in select c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='saas_billing_projection_test'and c.relkind='r'loop
  execute format('revoke all on table saas_billing_projection_test.%I from public,anon,authenticated,service_role,app_tenant_runtime',r.relname);
  execute format('alter table saas_billing_projection_test.%I owner to saas_control_owner',r.relname);
  execute format('alter table saas_billing_projection_test.%I enable row level security',r.relname);
  execute format('alter table saas_billing_projection_test.%I force row level security',r.relname);
  execute format('create policy projection_owner on saas_billing_projection_test.%I to saas_control_owner using(true)with check(true)',r.relname);
 end loop;
 for r in select p.oid::regprocedure identity from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='saas_billing_projection_test'loop
  execute format('revoke all on function %s from public,anon,authenticated,service_role,app_tenant_runtime',r.identity);
  execute format('alter function %s owner to saas_control_owner',r.identity);
 end loop;
end $ownership$;
alter schema saas_billing_projection_test owner to saas_control_owner;
grant usage on schema saas_billing_projection_test to app_tenant_runtime;
grant execute on function saas_billing_projection_test.issue_schedule_stepup(uuid,bigint,jsonb),
 saas_billing_projection_test.approve_schedule(uuid,bigint,jsonb,text,text),
 saas_billing_projection_test.reconcile_and_project(uuid,uuid,jsonb),
 saas_billing_projection_test.read_projection(uuid,bigint,uuid)to app_tenant_runtime;
commit;
