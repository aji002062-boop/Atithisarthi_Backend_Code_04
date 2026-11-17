-- LOCAL SYNTHETIC CANDIDATE ONLY. This is NOT a Supabase installer.
-- Durable TEST provider infrastructure; canonical invoices/entitlements are not projected.
begin;
set local lock_timeout='2s';
set local statement_timeout='30s';
set local search_path=pg_catalog,public;
do $guard$
begin
 if current_database() !~ '^task8_disposable_provider_[0-9]+_[0-9a-f]+$'
    or current_setting('app.task8_disposable',true) is distinct from 'task8_synthetic_only'
    or current_user<>'postgres' or not exists(select from pg_roles where rolname=current_user and rolsuper)
    or to_regnamespace('saas_billing_test') is not null
    or to_regprocedure('saas_control.authorize(uuid,bigint,text,uuid)') is null
    or not exists(select from pg_roles where rolname='saas_control_owner' and not rolcanlogin and not rolinherit
                   and not rolsuper and not rolbypassrls and not rolcreatedb and not rolcreaterole and not rolreplication)
 then raise exception 'TASK8_PROVIDER_LOCAL_SYNTHETIC_DATABASE_REQUIRED'; end if;
end $guard$;
create schema saas_billing_test;
revoke all on schema saas_billing_test from public,anon,authenticated,service_role,app_tenant_runtime;

create table saas_billing_test.settings(
 singleton boolean primary key default true check(singleton),
 enabled boolean not null default false,
 mode text not null default 'test' check(mode='test'),
 production_activation boolean not null default false check(not production_activation)
);
insert into saas_billing_test.settings(singleton)values(true);
create table saas_billing_test.bindings(
 id uuid primary key default gen_random_uuid(),
 account_id text not null check(account_id ~ '^acc_[A-Za-z0-9]{1,100}$'),
 credential_version text not null check(credential_version ~ '^[A-Za-z0-9._-]{1,60}$'),
 mode text not null default 'test' check(mode='test'),
 enabled boolean not null default false,
 created_at timestamptz not null default clock_timestamp(),
 unique(account_id,credential_version),unique(id,account_id)
);
create table saas_billing_test.plan_mappings(
 id uuid primary key default gen_random_uuid(),
 binding_id uuid not null references saas_billing_test.bindings(id),
 plan_version_id uuid not null references saas_control.plan_versions(id),
 provider_plan_id text not null check(provider_plan_id ~ '^plan_[A-Za-z0-9]{1,100}$'),
 total_count integer not null check(total_count between 1 and 1000),
 created_at timestamptz not null default clock_timestamp(),
 unique(binding_id,provider_plan_id), unique(id,binding_id)
);
create table saas_billing_test.proofs(
 token_digest text primary key check(token_digest ~ '^[a-f0-9]{64}$'),
 session_id uuid not null references public.auth_sessions(id),
 session_version bigint not null check(session_version>0),
 operation text not null check(operation in('initiate','cancel')),
 payload_digest text not null check(payload_digest ~ '^[a-f0-9]{64}$'),
 expires_at timestamptz not null,
 consumed_at timestamptz
);
create table saas_billing_test.intents(
 id uuid primary key default gen_random_uuid(),
 tenant_id uuid not null,
 contract_id uuid not null,
 plan_mapping_id uuid not null references saas_billing_test.plan_mappings(id),
 binding_id uuid not null references saas_billing_test.bindings(id),
 account_id text not null,
 operation text not null check(operation in('initiate','cancel')),
 target_intent_id uuid,
 actor_id bigint not null references public.admin_users(id),
 idempotency_key text not null check(idempotency_key ~ '^[A-Za-z0-9._:-]{8,120}$'),
 payload_digest text not null check(payload_digest ~ '^[a-f0-9]{64}$'),
 terms jsonb not null check(jsonb_typeof(terms)='object' and octet_length(terms::text)<=16000),
 justification text not null check(length(btrim(justification))between 8 and 500),
 terms_digest text not null check(terms_digest ~ '^[a-f0-9]{64}$'),
 total_count integer not null check(total_count between 1 and 1000),
 state text not null default 'ready' check(state in('ready','dispatching','bound','unknown','rejected')),
 provider_subscription_id text check(provider_subscription_id ~ '^sub_[A-Za-z0-9]{1,100}$'),
 fence uuid,
 lease_until timestamptz,
 created_at timestamptz not null default clock_timestamp(),
 updated_at timestamptz not null default clock_timestamp(),
 unique(actor_id,idempotency_key),unique(tenant_id,id),
 foreign key(binding_id,account_id)references saas_billing_test.bindings(id,account_id),
 foreign key(tenant_id,contract_id)references saas_control.contracts(tenant_id,id),
 foreign key(tenant_id,target_intent_id)references saas_billing_test.intents(tenant_id,id),
 foreign key(plan_mapping_id,binding_id)references saas_billing_test.plan_mappings(id,binding_id),
 check((operation='initiate'and target_intent_id is null)or(operation='cancel'and target_intent_id is not null))
);
create unique index provider_test_subscription_binding on saas_billing_test.intents(account_id,provider_subscription_id)
 where operation='initiate' and provider_subscription_id is not null;
create unique index provider_test_single_initiation on saas_billing_test.intents(tenant_id,contract_id)
 where operation='initiate' and state<>'rejected';
create table saas_billing_test.inbox(
 id uuid primary key default gen_random_uuid(),
 binding_id uuid not null references saas_billing_test.bindings(id),
 account_id text not null,
 provider_event_id text not null check(provider_event_id ~ '^[A-Za-z0-9_-]{1,120}$'),
 body_digest text not null check(body_digest ~ '^[a-f0-9]{64}$'),
 normalized_event jsonb not null check(jsonb_typeof(normalized_event)='object' and octet_length(normalized_event::text)<=16000),
 event_type text not null,
 intent_id uuid references saas_billing_test.intents(id),
 provider_subscription_id text not null check(provider_subscription_id ~ '^sub_[A-Za-z0-9]{1,100}$'),
 provider_payment_id text check(provider_payment_id ~ '^pay_[A-Za-z0-9]{1,100}$'),
 state text not null check(state in('pending','processing','reconciled','quarantine','ignored')),
 fence uuid,
 lease_until timestamptz,
 attempts integer not null default 0 check(attempts between 0 and 5),
 reason_code text check(reason_code ~ '^TASK8_PROVIDER_[A-Z_]{1,80}$'),
 created_at timestamptz not null default clock_timestamp(),
 updated_at timestamptz not null default clock_timestamp(),
 foreign key(binding_id,account_id)references saas_billing_test.bindings(id,account_id),
 unique(account_id,provider_event_id)
);
create table saas_billing_test.evidence(
 id uuid primary key default gen_random_uuid(),
 inbox_id uuid not null unique references saas_billing_test.inbox(id),
 binding_id uuid not null references saas_billing_test.bindings(id),
 account_id text not null,
 intent_id uuid not null references saas_billing_test.intents(id),
 provider_subscription_id text not null,
 provider_payment_id text,
 provider_invoice_id text,
 amount_minor bigint,
 currency text,
 captured boolean not null,
 evidence_digest text not null check(evidence_digest ~ '^[a-f0-9]{64}$'),
 canonical_invoice_id uuid references saas_control.invoices(id),
 projected boolean not null default false check(not projected),
 created_at timestamptz not null default clock_timestamp(),
 foreign key(binding_id,account_id)references saas_billing_test.bindings(id,account_id),
 check(canonical_invoice_id is null),
 check(not captured or (provider_payment_id is not null and provider_invoice_id is not null and amount_minor>0 and currency='INR'))
);
create unique index provider_test_single_payment_evidence on saas_billing_test.evidence(account_id,provider_payment_id)where captured;
create table saas_billing_test.audit(
 id uuid primary key default gen_random_uuid(),
 intent_id uuid references saas_billing_test.intents(id),
 inbox_id uuid references saas_billing_test.inbox(id),
 action text not null check(action in('intent.ready','dispatch.claim','dispatch.bound','dispatch.unknown','dispatch.rejected',
  'inbox.received','inbox.quarantine','reconcile.claim','reconcile.reconciled','reconcile.quarantine','reconcile.ignored','reconcile.retry')),
 actor_id bigint references public.admin_users(id),
 created_at timestamptz not null default clock_timestamp()
);

create function saas_billing_test.fail(p_code text)returns void language plpgsql
set search_path=pg_catalog as $$begin raise exception using message=p_code,errcode='P0001';end$$;
create function saas_billing_test.shape(p_value jsonb,p_required text[],p_optional text[] default array[]::text[])returns void language plpgsql
set search_path=pg_catalog as $$begin
 if p_value is null or jsonb_typeof(p_value)<>'object' or octet_length(p_value::text)>16000
 or exists(select from unnest(p_required)k where not p_value?k)
 or exists(select from jsonb_object_keys(p_value)k where not k=any(p_required||p_optional))
 then perform saas_billing_test.fail('TASK8_PROVIDER_INVALID_FIELDS');end if;
end$$;
create function saas_billing_test.gate()returns void language plpgsql
set search_path=pg_catalog as $$begin
 if not exists(select from saas_billing_test.settings where singleton and enabled and mode='test'and not production_activation)
 or not exists(select from saas_control.runtime_config where singleton and enabled and not production_activation and provider_mode='mock_test')
 then perform saas_billing_test.fail('TASK8_PROVIDER_DISABLED');end if;
end$$;
create function saas_billing_test.valid_subscription(p_value jsonb)returns void language plpgsql
set search_path=pg_catalog as $$begin
 perform saas_billing_test.shape(p_value,array['id','planId','status','totalCount','paidCount','quantity','currentStart','currentEnd','startAt','endedAt','attemptId'],array['entity']);
 if exists(select from unnest(array['id','planId','status','totalCount','paidCount','quantity'])k where p_value->>k is null)
 or exists(select from unnest(array['totalCount','paidCount','quantity'])k where jsonb_typeof(p_value->k)<>'number')
 or p_value->>'id' !~ '^sub_[A-Za-z0-9]{1,100}$'or p_value->>'planId' !~ '^plan_[A-Za-z0-9]{1,100}$'
 or p_value->>'status'not in('created','authenticated','active','pending','halted','cancelled','completed','expired','paused','resumed')
 or p_value->>'totalCount'!~'^[1-9][0-9]{0,3}$'or(p_value->>'totalCount')::integer>1000
 or p_value->>'paidCount'!~'^[0-9]{1,4}$'or(p_value->>'paidCount')::integer>(p_value->>'totalCount')::integer
 or p_value->>'quantity'<>'1'
 or exists(select from unnest(array['currentStart','currentEnd','startAt','endedAt'])k
    where p_value->k<>'null'::jsonb and(jsonb_typeof(p_value->k)<>'number'or p_value->>k!~'^[0-9]{1,12}$'))
 or(p_value->'attemptId'<>'null'::jsonb and(jsonb_typeof(p_value->'attemptId')<>'string'
    or p_value->>'attemptId'!~'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$'))
 or(p_value?'entity'and p_value->>'entity'is distinct from'subscription')
 then perform saas_billing_test.fail('TASK8_PROVIDER_SUBSCRIPTION_INVALID');end if;
end$$;
create function saas_billing_test.valid_payment(p_value jsonb)returns void language plpgsql
set search_path=pg_catalog as $$begin
 perform saas_billing_test.shape(p_value,array['id','invoiceId','amountMinor','currency','status','captured','amountRefunded'],array['entity']);
 if exists(select from unnest(array['id','amountMinor','currency','status','captured','amountRefunded'])k where p_value->>k is null)
 or exists(select from unnest(array['amountMinor','amountRefunded'])k where jsonb_typeof(p_value->k)<>'number')
 or jsonb_typeof(p_value->'captured')<>'boolean'
 or p_value->>'id'!~'^pay_[A-Za-z0-9]{1,100}$'or(p_value->>'invoiceId'is not null and p_value->>'invoiceId'!~'^inv_[A-Za-z0-9]{1,100}$')
 or p_value->>'amountMinor'!~'^[0-9]{1,13}$'or p_value->>'currency'<>'INR'
 or p_value->>'status'not in('created','authorized','captured','refunded','failed')
 or p_value->>'captured'not in('true','false')or p_value->>'amountRefunded'!~'^[0-9]{1,13}$'
 or(p_value->>'amountRefunded')::numeric>(p_value->>'amountMinor')::numeric
 or(p_value?'entity'and p_value->>'entity'is distinct from'payment')
 then perform saas_billing_test.fail('TASK8_PROVIDER_PAYMENT_INVALID');end if;
end$$;
create function saas_billing_test.issue_stepup(p_session uuid,p_version bigint,p_operation text,p_payload jsonb)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_actor bigint;v_token text;v_until timestamptz;
begin
 perform saas_billing_test.gate();
 if p_operation is null or p_operation not in('initiate','cancel')then perform saas_billing_test.fail('TASK8_PROVIDER_OPERATION_INVALID');end if;
 perform saas_billing_test.shape(p_payload,array['tenantId','reason'],case when p_operation='initiate'then array['contractId','planMappingId','totalCount']else array['intentId']end);
 v_actor:=saas_control.authorize(p_session,p_version,'provider_test.'||p_operation,(p_payload->>'tenantId')::uuid);
 v_token:=encode(sha256(convert_to(gen_random_uuid()::text||gen_random_uuid()::text,'UTF8')),'hex');
 v_until:=clock_timestamp()+interval'5 minutes';
 insert into saas_billing_test.proofs values(encode(sha256(convert_to(v_token,'UTF8')),'hex'),p_session,p_version,p_operation,saas_control.digest(p_payload),v_until,null);
 return jsonb_build_object('token',v_token,'expiresAt',v_until);
end$$;
create function saas_billing_test.admin(p_session uuid,p_version bigint,p_operation text,p_payload jsonb,p_key text,p_proof text)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_actor bigint;v_tenant uuid;v_intent saas_billing_test.intents;v_target saas_billing_test.intents;
 v_mapping saas_billing_test.plan_mappings;v_contract saas_control.contracts;v_plan saas_control.plan_versions;v_terms jsonb;v_digest text;
begin
 perform saas_billing_test.gate();
 if p_operation is null or p_operation not in('initiate','cancel')then perform saas_billing_test.fail('TASK8_PROVIDER_OPERATION_INVALID');end if;
 perform saas_billing_test.shape(p_payload,case when p_operation='initiate'then array['tenantId','contractId','planMappingId','totalCount','reason']else array['tenantId','intentId','reason']end);
 if p_key is null or p_key!~'^[A-Za-z0-9._:-]{8,120}$'or p_payload->>'reason'is null or length(btrim(p_payload->>'reason'))not between 8 and 500 then perform saas_billing_test.fail('TASK8_PROVIDER_REQUEST_INVALID');end if;
 v_tenant:=(p_payload->>'tenantId')::uuid;
 v_actor:=saas_control.authorize(p_session,p_version,'provider_test.'||p_operation,v_tenant);
 v_digest:=saas_control.digest(p_payload);
 perform pg_advisory_xact_lock(hashtextextended('task8-provider-intent:'||v_actor::text||':'||p_key,0));
 select * into v_intent from saas_billing_test.intents where actor_id=v_actor and idempotency_key=p_key;
 if found then
  if v_intent.payload_digest<>v_digest or v_intent.operation<>p_operation then perform saas_billing_test.fail('TASK8_PROVIDER_IDEMPOTENCY_CONFLICT');end if;
  return jsonb_build_object('intentId',v_intent.id,'state',v_intent.state,'duplicate',true);
 end if;
 update saas_billing_test.proofs set consumed_at=clock_timestamp()
 where token_digest=encode(sha256(convert_to(coalesce(p_proof,''),'UTF8')),'hex')and session_id=p_session and session_version=p_version
 and operation=p_operation and payload_digest=v_digest and consumed_at is null and expires_at>clock_timestamp();
 if not found then perform saas_billing_test.fail('TASK8_PROVIDER_STEPUP_INVALID');end if;
 if p_operation='initiate'then
  perform 1 from saas_control.tenant_lifecycle where tenant_id=v_tenant for update;
  select * into v_contract from saas_control.contracts where id=(p_payload->>'contractId')::uuid and tenant_id=v_tenant and mode='paid';
  if not found then perform saas_billing_test.fail('TASK8_PROVIDER_CONTRACT_MISMATCH');end if;
  if not exists(select from saas_control.subscriptions where tenant_id=v_tenant and contract_id=v_contract.id and cancelled_at is null)
  then perform saas_billing_test.fail('TASK8_PROVIDER_CONTRACT_MISMATCH');end if;
  perform pg_advisory_xact_lock(hashtextextended('task8-provider-contract:'||v_tenant::text||':'||v_contract.id::text,0));
  if exists(select from saas_billing_test.intents where tenant_id=v_tenant and contract_id=v_contract.id and operation='initiate'and state<>'rejected')
  then perform saas_billing_test.fail('TASK8_PROVIDER_INITIATION_EXISTS');end if;
  select * into v_mapping from saas_billing_test.plan_mappings where id=(p_payload->>'planMappingId')::uuid and plan_version_id=v_contract.plan_version_id;
  if not found then perform saas_billing_test.fail('TASK8_PROVIDER_PLAN_MAPPING_MISMATCH');end if;
  select * into v_plan from saas_control.plan_versions where id=v_mapping.plan_version_id and retired_at is null and tax_reviewed;
  if not found or v_contract.snapshot is distinct from saas_control.plan_projection(v_plan)
   or p_payload->>'totalCount'is null or jsonb_typeof(p_payload->'totalCount')<>'number'
   or p_payload->>'totalCount'!~'^[1-9][0-9]{0,3}$'or(p_payload->>'totalCount')::integer<>v_mapping.total_count
   or(v_plan.billing_interval='year'and v_mapping.total_count>100)
   or v_plan.amount_minor+floor((v_plan.amount_minor::numeric*v_plan.tax_bps+5000)/10000)::bigint not between 100 and 4294967295
   then perform saas_billing_test.fail('TASK8_PROVIDER_TERMS_MISMATCH');end if;
  v_terms:=v_contract.snapshot||jsonb_build_object('totalCount',v_mapping.total_count,'quantity',1,
   'totalMinor',v_plan.amount_minor+floor((v_plan.amount_minor::numeric*v_plan.tax_bps+5000)/10000)::bigint);
 else
  select * into v_target from saas_billing_test.intents where id=(p_payload->>'intentId')::uuid and tenant_id=v_tenant and operation='initiate'and state='bound';
  if not found then perform saas_billing_test.fail('TASK8_PROVIDER_SUBSCRIPTION_NOT_BOUND');end if;
  select * into v_mapping from saas_billing_test.plan_mappings where id=v_target.plan_mapping_id;
  v_contract.id:=v_target.contract_id;v_terms:=v_target.terms;
 end if;
 if not exists(select from saas_billing_test.bindings where id=v_mapping.binding_id and enabled and mode='test')then perform saas_billing_test.fail('TASK8_PROVIDER_BINDING_DISABLED');end if;
 insert into saas_billing_test.intents(tenant_id,contract_id,plan_mapping_id,binding_id,account_id,operation,target_intent_id,actor_id,idempotency_key,payload_digest,terms,justification,terms_digest,total_count,provider_subscription_id)
 values(v_tenant,v_contract.id,v_mapping.id,v_mapping.binding_id,(select account_id from saas_billing_test.bindings where id=v_mapping.binding_id),p_operation,v_target.id,v_actor,p_key,v_digest,v_terms,p_payload->>'reason',saas_control.digest(v_terms),v_mapping.total_count,v_target.provider_subscription_id)returning * into v_intent;
 insert into saas_billing_test.audit(intent_id,action,actor_id)values(v_intent.id,'intent.ready',v_actor);
 return jsonb_build_object('intentId',v_intent.id,'state',v_intent.state,'duplicate',false);
end$$;

create function saas_billing_test.dispatch_claim(p_intent uuid)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_i saas_billing_test.intents;v_b saas_billing_test.bindings;v_m saas_billing_test.plan_mappings;
begin
 perform saas_billing_test.gate();select * into v_i from saas_billing_test.intents where id=p_intent for update;
 if not found then perform saas_billing_test.fail('TASK8_PROVIDER_INTENT_NOT_FOUND');end if;
 select * into v_b from saas_billing_test.bindings where id=v_i.binding_id and enabled;
 if not found then perform saas_billing_test.fail('TASK8_PROVIDER_BINDING_DISABLED');end if;
 if v_i.state='dispatching'and v_i.lease_until<=clock_timestamp()then
  update saas_billing_test.intents set state='unknown',fence=null,lease_until=null,updated_at=clock_timestamp()where id=p_intent;
  insert into saas_billing_test.audit(intent_id,action)values(p_intent,'dispatch.unknown');
  return jsonb_build_object('intentId',p_intent,'state','unknown');
 elsif v_i.state<>'ready'then return jsonb_build_object('intentId',p_intent,'state',v_i.state);end if;
 if v_i.operation='initiate'then
  perform 1 from saas_control.tenant_lifecycle where tenant_id=v_i.tenant_id for update;
  if not exists(select from saas_control.subscriptions where tenant_id=v_i.tenant_id and contract_id=v_i.contract_id
    and cancelled_at is null and status not in('cancelled','suspended'))
  then perform saas_billing_test.fail('TASK8_PROVIDER_CURRENT_CONTRACT_REQUIRED');end if;
 end if;
 select * into v_m from saas_billing_test.plan_mappings where id=v_i.plan_mapping_id;
 update saas_billing_test.intents set state='dispatching',fence=gen_random_uuid(),lease_until=clock_timestamp()+interval'30 seconds',updated_at=clock_timestamp()where id=p_intent returning * into v_i;
 insert into saas_billing_test.audit(intent_id,action)values(p_intent,'dispatch.claim');
 return jsonb_build_object('intentId',v_i.id,'fence',v_i.fence,'state',v_i.state,'operation',v_i.operation,
  'accountId',v_b.account_id,'credentialVersion',v_b.credential_version,'providerPlanId',v_m.provider_plan_id,
  'providerSubscriptionId',v_i.provider_subscription_id,'totalCount',v_i.total_count,'amountMinor',v_i.terms->'totalMinor',
  'currency',v_i.terms->'currency','billingInterval',v_i.terms->'interval','termsDigest',v_i.terms_digest);
end$$;
create function saas_billing_test.dispatch_finish(p_intent uuid,p_fence uuid,p_status text,p_evidence jsonb)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_i saas_billing_test.intents;v_m saas_billing_test.plan_mappings;v_target saas_billing_test.intents;
begin
 perform saas_billing_test.gate();select * into v_i from saas_billing_test.intents where id=p_intent for update;
 if not found or v_i.state<>'dispatching'or v_i.fence is distinct from p_fence or v_i.lease_until<=clock_timestamp()then perform saas_billing_test.fail('TASK8_PROVIDER_LEASE_STALE');end if;
 if not exists(select from saas_billing_test.bindings where id=v_i.binding_id and enabled)then perform saas_billing_test.fail('TASK8_PROVIDER_BINDING_DISABLED');end if;
 if p_status is null or p_status not in('bound','unknown','rejected')then perform saas_billing_test.fail('TASK8_PROVIDER_STATE_INVALID');end if;
 if p_status='bound'then
  perform saas_billing_test.valid_subscription(p_evidence);select * into v_m from saas_billing_test.plan_mappings where id=v_i.plan_mapping_id;
  if p_evidence->>'planId'<>v_m.provider_plan_id or(p_evidence->>'totalCount')::integer<>v_i.total_count
  then perform saas_billing_test.fail('TASK8_PROVIDER_ENTITY_MISMATCH');end if;
  if v_i.operation='initiate'then
   if p_evidence->>'attemptId'is distinct from v_i.id::text then perform saas_billing_test.fail('TASK8_PROVIDER_ATTEMPT_MISMATCH');end if;
  else
   select * into v_target from saas_billing_test.intents where id=v_i.target_intent_id;
   if p_evidence->>'id'is distinct from v_i.provider_subscription_id or p_evidence->>'attemptId'is distinct from v_target.id::text
   then perform saas_billing_test.fail('TASK8_PROVIDER_ENTITY_MISMATCH');end if;
  end if;
 else
  perform saas_billing_test.shape(p_evidence,array['code']);
  if p_evidence->>'code'is null or p_evidence->>'code'!~'^TASK8_PROVIDER_[A-Z_]{1,80}$'then perform saas_billing_test.fail('TASK8_PROVIDER_EVIDENCE_INVALID');end if;
 end if;
 update saas_billing_test.intents set state=p_status,provider_subscription_id=case when p_status='bound'then p_evidence->>'id'else provider_subscription_id end,
  fence=null,lease_until=null,updated_at=clock_timestamp()where id=p_intent;
 insert into saas_billing_test.audit(intent_id,action)values(p_intent,'dispatch.'||p_status);
 return jsonb_build_object('intentId',p_intent,'state',p_status);
end$$;

create function saas_billing_test.ingest(p_account text,p_version text,p_event text,p_digest text,p_normalized jsonb)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_b saas_billing_test.bindings;v_e saas_billing_test.inbox;v_i saas_billing_test.intents;v_state text;
begin
 perform saas_billing_test.gate();
 select * into v_b from saas_billing_test.bindings where account_id=p_account and credential_version=p_version and enabled and mode='test';
 if not found then perform saas_billing_test.fail('TASK8_PROVIDER_BINDING_DISABLED');end if;
 if p_event is null or p_event!~'^[A-Za-z0-9_-]{1,120}$'or p_digest is null or p_digest!~'^[a-f0-9]{64}$'then perform saas_billing_test.fail('TASK8_PROVIDER_EVENT_INVALID');end if;
 perform saas_billing_test.shape(p_normalized,array['eventId','event','accountId','createdAt','bodyDigest','subscription','payment']);
 perform saas_billing_test.valid_subscription(p_normalized->'subscription');
 if p_normalized->'payment'<>'null'::jsonb then perform saas_billing_test.valid_payment(p_normalized->'payment');end if;
 if p_normalized->>'eventId'is distinct from p_event or p_normalized->>'accountId'is distinct from p_account or p_normalized->>'bodyDigest'is distinct from p_digest
 or p_normalized->>'event'is null or p_normalized->>'event'not in('subscription.authenticated','subscription.activated','subscription.charged','subscription.completed','subscription.updated','subscription.pending','subscription.halted','subscription.cancelled','subscription.paused','subscription.resumed')
 or p_normalized->>'createdAt'is null or jsonb_typeof(p_normalized->'createdAt')<>'number'or p_normalized->>'createdAt'!~'^[0-9]{1,12}$' then perform saas_billing_test.fail('TASK8_PROVIDER_EVENT_INVALID');end if;
 perform pg_advisory_xact_lock(hashtextextended('task8-provider-inbox:'||v_b.account_id||':'||p_event,0));
 select * into v_e from saas_billing_test.inbox where account_id=v_b.account_id and provider_event_id=p_event;
 if found then
  if v_e.body_digest<>p_digest or v_e.normalized_event is distinct from p_normalized then perform saas_billing_test.fail('TASK8_PROVIDER_EVENT_CONFLICT');end if;
  return jsonb_build_object('eventId',v_e.id,'state',v_e.state,'duplicate',true);
 end if;
 select * into v_i from saas_billing_test.intents where account_id=v_b.account_id and operation='initiate'and state='bound'and provider_subscription_id=p_normalized#>>'{subscription,id}';
 v_state:=case when found then'pending'else'quarantine'end;
 insert into saas_billing_test.inbox(binding_id,account_id,provider_event_id,body_digest,normalized_event,event_type,intent_id,provider_subscription_id,provider_payment_id,state,reason_code)
 values(v_b.id,v_b.account_id,p_event,p_digest,p_normalized,p_normalized->>'event',v_i.id,p_normalized#>>'{subscription,id}',p_normalized#>>'{payment,id}',v_state,
  case when v_state='quarantine'then'TASK8_PROVIDER_SUBSCRIPTION_NOT_BOUND'else null end)returning * into v_e;
 insert into saas_billing_test.audit(inbox_id,action)values(v_e.id,case when v_state='pending'then'inbox.received'else'inbox.quarantine'end);
 return jsonb_build_object('eventId',v_e.id,'state',v_e.state,'duplicate',false);
end$$;
create function saas_billing_test.reconcile_claim(p_event uuid)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_e saas_billing_test.inbox;v_i saas_billing_test.intents;v_b saas_billing_test.bindings;v_m saas_billing_test.plan_mappings;
begin
 perform saas_billing_test.gate();select * into v_e from saas_billing_test.inbox where id=p_event for update;
 if not found then perform saas_billing_test.fail('TASK8_PROVIDER_EVENT_NOT_FOUND');end if;
 if v_e.state not in('pending','processing')or(v_e.lease_until>clock_timestamp())then return jsonb_build_object('eventId',p_event,'state',v_e.state);end if;
 if v_e.attempts>=5 then
  update saas_billing_test.inbox set state='quarantine',fence=null,lease_until=null,reason_code='TASK8_PROVIDER_RECONCILE_LIMIT',updated_at=clock_timestamp()where id=p_event;
  insert into saas_billing_test.audit(inbox_id,action)values(p_event,'reconcile.quarantine');return jsonb_build_object('eventId',p_event,'state','quarantine');
 end if;
 select * into v_i from saas_billing_test.intents where id=v_e.intent_id and account_id=v_e.account_id and operation='initiate'and state='bound';
 if not found then perform saas_billing_test.fail('TASK8_PROVIDER_SUBSCRIPTION_NOT_BOUND');end if;
 select * into v_b from saas_billing_test.bindings where id=v_i.binding_id and enabled;
 if not found then perform saas_billing_test.fail('TASK8_PROVIDER_BINDING_DISABLED');end if;
 select * into v_m from saas_billing_test.plan_mappings where id=v_i.plan_mapping_id;
 update saas_billing_test.inbox set state='processing',fence=gen_random_uuid(),lease_until=clock_timestamp()+interval'30 seconds',attempts=attempts+1,updated_at=clock_timestamp()where id=p_event returning * into v_e;
 insert into saas_billing_test.audit(inbox_id,action)values(p_event,'reconcile.claim');
 return jsonb_build_object('eventId',v_e.id,'fence',v_e.fence,'state',v_e.state,'eventType',v_e.event_type,
 'providerEventId',v_e.provider_event_id,'providerSubscriptionId',v_e.provider_subscription_id,'providerPaymentId',v_e.provider_payment_id,
 'providerPlanId',v_m.provider_plan_id,'totalCount',v_i.total_count,'amountMinor',v_i.terms->'totalMinor','currency',v_i.terms->'currency',
 'billingInterval',v_i.terms->'interval','termsDigest',v_i.terms_digest,'accountId',v_b.account_id,'credentialVersion',v_b.credential_version,'intentId',v_i.id);
end$$;
create function saas_billing_test.reconcile_finish(p_event uuid,p_fence uuid,p_status text,p_evidence jsonb)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_e saas_billing_test.inbox;v_i saas_billing_test.intents;v_m saas_billing_test.plan_mappings;v_s jsonb;v_p jsonb;v_pay jsonb;v_inv jsonb;v_captured boolean:=false;v_old saas_billing_test.evidence;
begin
 perform saas_billing_test.gate();select * into v_e from saas_billing_test.inbox where id=p_event for update;
 if not found or v_e.state<>'processing'or v_e.fence is distinct from p_fence or v_e.lease_until<=clock_timestamp()then perform saas_billing_test.fail('TASK8_PROVIDER_LEASE_STALE');end if;
 if not exists(select from saas_billing_test.bindings where id=v_e.binding_id and enabled)then perform saas_billing_test.fail('TASK8_PROVIDER_BINDING_DISABLED');end if;
 if p_status is null or p_status not in('reconciled','quarantine','ignored','retry')then perform saas_billing_test.fail('TASK8_PROVIDER_STATE_INVALID');end if;
 if p_status='reconciled'then
  perform saas_billing_test.shape(p_evidence,array['subscription','plan','payment','invoice']);
  v_s:=p_evidence->'subscription';v_p:=p_evidence->'plan';v_pay:=p_evidence->'payment';v_inv:=p_evidence->'invoice';
  perform saas_billing_test.valid_subscription(v_s);
  perform saas_billing_test.shape(v_p,array['id','name','amountMinor','currency','interval','billingInterval'],array['entity','attemptId']);
  select * into v_i from saas_billing_test.intents where id=v_e.intent_id and account_id=v_e.account_id and operation='initiate'and state='bound';
  select * into v_m from saas_billing_test.plan_mappings where id=v_i.plan_mapping_id;
  if v_s->>'id'is distinct from v_e.provider_subscription_id or v_s->>'planId'is distinct from v_m.provider_plan_id
   or v_s->>'attemptId'is distinct from v_i.id::text or(v_s->>'totalCount')::integer<>v_i.total_count
   or v_p->>'id'is distinct from v_m.provider_plan_id or v_p->>'amountMinor'is distinct from v_i.terms->>'totalMinor'
   or v_p->>'currency'is distinct from v_i.terms->>'currency' or v_p->>'interval'is distinct from v_i.terms->>'interval' or v_p->>'billingInterval'is distinct from'1'
   or jsonb_typeof(v_p->'name')is distinct from'string' or length(v_p->>'name')>250 or v_p->>'name'~'[[:cntrl:]]'
   or exists(select from unnest(array['amountMinor','billingInterval'])k where jsonb_typeof(v_p->k)<>'number')
   or(v_p?'entity'and v_p->>'entity'is distinct from'plan')
   or(v_p?'attemptId'and v_p->'attemptId'<>'null'::jsonb and(v_p->>'attemptId'!~'^[0-9a-fA-F-]{36}$'or jsonb_typeof(v_p->'attemptId')<>'string'))
  then perform saas_billing_test.fail('TASK8_PROVIDER_ENTITY_MISMATCH');end if;
  if v_e.event_type='subscription.charged'then
   perform saas_billing_test.valid_payment(v_pay);
   perform saas_billing_test.shape(v_inv,array['id','subscriptionId','paymentId','status','amountMinor','amountPaidMinor','currency','billingStart','billingEnd'],array['entity']);
   if v_pay->>'id'is distinct from v_e.provider_payment_id or v_pay->>'status'<>'captured'or v_pay->>'captured'<>'true'or v_pay->>'amountRefunded'<>'0'
   or v_pay->>'amountMinor'is distinct from v_i.terms->>'totalMinor' or v_pay->>'currency'is distinct from v_i.terms->>'currency'
   or v_pay->>'invoiceId'is null or v_inv->>'id'is distinct from v_pay->>'invoiceId'
   or v_inv->>'subscriptionId'is distinct from v_e.provider_subscription_id or v_inv->>'paymentId'is distinct from v_pay->>'id'
   or v_inv->>'status'is distinct from'paid'or v_inv->>'amountMinor'is distinct from v_i.terms->>'totalMinor'
   or v_inv->>'amountPaidMinor'is distinct from v_i.terms->>'totalMinor'or v_inv->>'currency'is distinct from v_i.terms->>'currency'
   or v_inv->>'billingStart'is null or v_inv->>'billingEnd'is null
   or exists(select from unnest(array['amountMinor','amountPaidMinor','billingStart','billingEnd'])k where jsonb_typeof(v_inv->k)<>'number')
   or(v_inv?'entity'and v_inv->>'entity'is distinct from'invoice')
   or v_inv->>'billingStart'!~'^[0-9]{1,12}$'or v_inv->>'billingEnd'!~'^[0-9]{1,12}$'
   or(v_inv->>'billingEnd')::bigint<=(v_inv->>'billingStart')::bigint
   then perform saas_billing_test.fail('TASK8_PROVIDER_CAPTURE_MISMATCH');end if;
   v_captured:=true;
  elsif v_pay<>'null'::jsonb or v_inv<>'null'::jsonb then perform saas_billing_test.fail('TASK8_PROVIDER_METADATA_ONLY_EVENT_REQUIRED');end if;
  -- Different replay headers cannot make a second charge record for one payment.
  if v_captured then
   perform pg_advisory_xact_lock(hashtextextended('task8-provider-payment:'||v_e.account_id||':'||(v_pay->>'id'),0));
   select * into v_old from saas_billing_test.evidence where account_id=v_e.account_id and provider_payment_id=v_pay->>'id'and captured;
   if found then
    if v_old.intent_id<>v_i.id or v_old.provider_invoice_id is distinct from v_inv->>'id'
     or v_old.amount_minor<>(v_pay->>'amountMinor')::bigint or v_old.currency is distinct from v_pay->>'currency'
    then perform saas_billing_test.fail('TASK8_PROVIDER_CAPTURE_CONFLICT');end if;
    p_status:='ignored';
   end if;
  end if;
  if p_status='reconciled'then
   insert into saas_billing_test.evidence(inbox_id,binding_id,account_id,intent_id,provider_subscription_id,provider_payment_id,provider_invoice_id,amount_minor,currency,captured,evidence_digest)
   values(v_e.id,v_i.binding_id,v_e.account_id,v_i.id,v_e.provider_subscription_id,case when v_captured then v_pay->>'id'end,
    case when v_captured then v_inv->>'id'end,case when v_captured then(v_pay->>'amountMinor')::bigint end,
    case when v_captured then v_pay->>'currency'end,v_captured,saas_control.digest(p_evidence));
  end if;
 else
  perform saas_billing_test.shape(p_evidence,array['code']);
  if p_evidence->>'code'is null or p_evidence->>'code'!~'^TASK8_PROVIDER_[A-Z_]{1,80}$'then perform saas_billing_test.fail('TASK8_PROVIDER_EVIDENCE_INVALID');end if;
 end if;
 if p_status='retry'then
  update saas_billing_test.inbox set state=case when attempts>=5 then'quarantine'else'pending'end,fence=null,
   lease_until=case when attempts>=5 then null else clock_timestamp()+interval'2 seconds'end,
   reason_code=p_evidence->>'code',updated_at=clock_timestamp()where id=p_event returning * into v_e;
  insert into saas_billing_test.audit(inbox_id,action)values(p_event,case when v_e.state='quarantine'then'reconcile.quarantine'else'reconcile.retry'end);
  return jsonb_build_object('eventId',p_event,'state',v_e.state,'providerEvidenceRecorded',false,'canonicalInvoiceProjected',false,'entitlementsChanged',false);
 end if;
 update saas_billing_test.inbox set state=p_status,fence=null,lease_until=null,
  reason_code=case when p_evidence?'code'then p_evidence->>'code'else null end,updated_at=clock_timestamp()where id=p_event;
 insert into saas_billing_test.audit(inbox_id,action)values(p_event,'reconcile.'||p_status);
 return jsonb_build_object('eventId',p_event,'state',p_status,'providerEvidenceRecorded',p_status='reconciled','canonicalInvoiceProjected',false,'entitlementsChanged',false);
end$$;

create function saas_billing_test.immutable()returns trigger language plpgsql set search_path=pg_catalog as $$
begin perform saas_billing_test.fail('TASK8_PROVIDER_IMMUTABLE_RECORD');return null;end$$;
create trigger immutable_provider_audit before update or delete on saas_billing_test.audit for each row execute function saas_billing_test.immutable();
create trigger immutable_provider_evidence before update or delete on saas_billing_test.evidence for each row execute function saas_billing_test.immutable();
create trigger immutable_provider_plan_mapping before update or delete on saas_billing_test.plan_mappings for each row execute function saas_billing_test.immutable();
create function saas_billing_test.intent_immutable_fields()returns trigger language plpgsql set search_path=pg_catalog as $$begin
 if tg_op='DELETE'or(to_jsonb(new)-array['state','provider_subscription_id','fence','lease_until','updated_at'])is distinct from(to_jsonb(old)-array['state','provider_subscription_id','fence','lease_until','updated_at'])
 then perform saas_billing_test.fail('TASK8_PROVIDER_IMMUTABLE_RECORD');end if;return new;end$$;
create trigger immutable_provider_intent before update or delete on saas_billing_test.intents for each row execute function saas_billing_test.intent_immutable_fields();
create function saas_billing_test.binding_immutable_fields()returns trigger language plpgsql set search_path=pg_catalog as $$begin
 if tg_op='DELETE'or(to_jsonb(new)-'enabled')is distinct from(to_jsonb(old)-'enabled')then perform saas_billing_test.fail('TASK8_PROVIDER_IMMUTABLE_RECORD');end if;return new;end$$;
create trigger immutable_provider_binding before update or delete on saas_billing_test.bindings for each row execute function saas_billing_test.binding_immutable_fields();
create function saas_billing_test.inbox_immutable_fields()returns trigger language plpgsql set search_path=pg_catalog as $$begin
 if tg_op='DELETE'or(to_jsonb(new)-array['state','fence','lease_until','attempts','reason_code','updated_at'])is distinct from(to_jsonb(old)-array['state','fence','lease_until','attempts','reason_code','updated_at'])
 then perform saas_billing_test.fail('TASK8_PROVIDER_IMMUTABLE_RECORD');end if;return new;end$$;
create trigger immutable_provider_inbox before update or delete on saas_billing_test.inbox for each row execute function saas_billing_test.inbox_immutable_fields();

do $ownership$
declare r record;
begin
 for r in select c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='saas_billing_test'and c.relkind='r'loop
  execute format('revoke all on table saas_billing_test.%I from public,anon,authenticated,service_role,app_tenant_runtime',r.relname);
  execute format('alter table saas_billing_test.%I owner to saas_control_owner',r.relname);
  execute format('alter table saas_billing_test.%I enable row level security',r.relname);
  execute format('alter table saas_billing_test.%I force row level security',r.relname);
  execute format('create policy provider_owner on saas_billing_test.%I to saas_control_owner using(true)with check(true)',r.relname);
 end loop;
 for r in select p.oid::regprocedure identity from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='saas_billing_test'loop
  execute format('revoke all on function %s from public,anon,authenticated,service_role,app_tenant_runtime',r.identity);
  execute format('alter function %s owner to saas_control_owner',r.identity);
 end loop;
end $ownership$;
alter schema saas_billing_test owner to saas_control_owner;
grant usage on schema saas_billing_test to app_tenant_runtime;
grant execute on function saas_billing_test.issue_stepup(uuid,bigint,text,jsonb),
 saas_billing_test.admin(uuid,bigint,text,jsonb,text,text),saas_billing_test.dispatch_claim(uuid),
 saas_billing_test.dispatch_finish(uuid,uuid,text,jsonb),saas_billing_test.ingest(text,text,text,text,jsonb),
 saas_billing_test.reconcile_claim(uuid),saas_billing_test.reconcile_finish(uuid,uuid,text,jsonb)to app_tenant_runtime;
-- No changes to the original schema, accepted functions, mock ledger or entitlements.
commit;
