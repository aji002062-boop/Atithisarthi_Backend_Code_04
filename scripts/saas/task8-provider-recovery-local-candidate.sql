-- LOCAL SYNTHETIC CANDIDATE ONLY. No target installer or provider mutation.
-- GET-only unknown dispatch recovery and append-only financial review dispositions.
begin;
set local lock_timeout='2s';set local statement_timeout='30s';set local search_path=pg_catalog;
do $guard$begin
 if current_database()!~'^task8_disposable_provider_[0-9]+_[0-9a-f]+$'
 or current_setting('app.task8_disposable',true)is distinct from'task8_synthetic_only'
 or current_setting('port')<>'55458'or current_setting('listen_addresses')<>'127.0.0.1'
 or current_user<>'postgres'or not exists(select from pg_roles where rolname=current_user and rolsuper)
 or to_regnamespace('saas_provider_recovery_test')is not null
 or to_regprocedure('saas_billing_test.dispatch_claim(uuid)')is null
 or to_regclass('saas_billing_projection_test.holds')is null
 or not exists(select from pg_roles where rolname='saas_control_owner'and not rolcanlogin and not rolinherit
  and not rolsuper and not rolbypassrls and not rolcreatedb and not rolcreaterole and not rolreplication)
 then raise exception 'TASK8_PROVIDER_RECOVERY_LOCAL_SYNTHETIC_DATABASE_REQUIRED';end if;
end $guard$;
create schema saas_provider_recovery_test;
revoke all on schema saas_provider_recovery_test from public,anon,authenticated,service_role,app_tenant_runtime;
create table saas_provider_recovery_test.settings(singleton boolean primary key default true check(singleton),
 enabled boolean not null default false,mode text not null default'test'check(mode='test'),
 production_activation boolean not null default false check(not production_activation));
insert into saas_provider_recovery_test.settings(singleton)values(true);
-- Historical session/actor/source UUIDs are validated snapshots, not cross-schema
-- FKs: adding parent RI triggers would silently alter accepted core fingerprints.
create table saas_provider_recovery_test.proofs(token_digest text primary key check(token_digest~'^[a-f0-9]{64}$'),
 session_id uuid not null,session_version bigint not null check(session_version>0),actor_id bigint not null check(actor_id>0),
 operation text not null check(operation in('unknown.resolve','hold.disposition')),payload_digest text not null check(payload_digest~'^[a-f0-9]{64}$'),
 expires_at timestamptz not null,consumed_at timestamptz);
create table saas_provider_recovery_test.requests(id uuid primary key default gen_random_uuid(),tenant_id uuid not null,intent_id uuid not null,
 session_id uuid not null,session_version bigint not null check(session_version>0),actor_id bigint not null check(actor_id>0),
 idempotency_key text not null check(idempotency_key~'^[A-Za-z0-9._:-]{8,120}$'),payload jsonb not null check(jsonb_typeof(payload)='object'),
 payload_digest text not null check(payload_digest~'^[a-f0-9]{64}$'),source_digest text not null check(source_digest~'^[a-f0-9]{64}$'),
 context jsonb not null check(jsonb_typeof(context)='object'),fence uuid not null,expires_at timestamptz not null,
 state text not null default'pending'check(state in('pending','resolved','held')),created_at timestamptz not null default clock_timestamp(),
 unique(actor_id,idempotency_key),check(expires_at>created_at));
create table saas_provider_recovery_test.decisions(id uuid primary key default gen_random_uuid(),request_id uuid not null unique references saas_provider_recovery_test.requests(id),
 tenant_id uuid not null,intent_id uuid not null,actor_id bigint not null check(actor_id>0),outcome text not null check(outcome in('resolved','held')),
 reason_code text not null check(reason_code~'^TASK8_PROVIDER_RECOVERY_[A-Z_]{1,80}$'),provider_subscription_id text,
 evidence_digest text not null check(evidence_digest~'^[a-f0-9]{64}$'),observed_at timestamptz,created_at timestamptz not null default clock_timestamp());
create table saas_provider_recovery_test.hold_dispositions(id uuid primary key default gen_random_uuid(),tenant_id uuid not null,hold_id uuid not null,
 session_id uuid not null,session_version bigint not null check(session_version>0),actor_id bigint not null check(actor_id>0),
 idempotency_key text not null check(idempotency_key~'^[A-Za-z0-9._:-]{8,120}$'),payload_digest text not null check(payload_digest~'^[a-f0-9]{64}$'),
 disposition text not null check(disposition in('retain_hold','external_action_required','linked_invoice_recorded')),
 canonical_invoice_id uuid,source_digest text not null check(source_digest~'^[a-f0-9]{64}$'),
 reason text not null check(length(btrim(reason))between 8 and 500),created_at timestamptz not null default clock_timestamp(),
 unique(actor_id,idempotency_key),check((disposition='linked_invoice_recorded')=(canonical_invoice_id is not null)));
create table saas_provider_recovery_test.audit(id uuid primary key default gen_random_uuid(),tenant_id uuid not null,actor_id bigint not null check(actor_id>0),
 request_id uuid references saas_provider_recovery_test.requests(id),disposition_id uuid references saas_provider_recovery_test.hold_dispositions(id),
 action text not null check(action in('request.prepared','request.resolved','request.held','hold.disposition')),created_at timestamptz not null default clock_timestamp());
create index recovery_request_tenant on saas_provider_recovery_test.requests(tenant_id,intent_id);
create index recovery_hold_tenant on saas_provider_recovery_test.hold_dispositions(tenant_id,hold_id);

create function saas_provider_recovery_test.fail(p_code text)returns void language plpgsql set search_path=pg_catalog as $$
begin raise exception using message=p_code,errcode='P0001';end$$;
create function saas_provider_recovery_test.gate()returns void language plpgsql set search_path=pg_catalog as $$
begin
 -- Every RPC gets a fresh authority/source snapshot. A caller must not carry an
 -- old REPEATABLE READ snapshot across a credential or grant revocation.
 if current_setting('transaction_isolation')<>'read committed'then perform saas_provider_recovery_test.fail('TASK8_PROVIDER_RECOVERY_FRESH_TRANSACTION_REQUIRED');end if;
 perform 1 from saas_control.runtime_config where singleton for share;
 perform 1 from saas_billing_test.settings where singleton for share;
 perform 1 from saas_provider_recovery_test.settings where singleton for share;
 perform saas_billing_test.gate();
 if not exists(select from saas_provider_recovery_test.settings where singleton and enabled and mode='test'and not production_activation)
 then perform saas_provider_recovery_test.fail('TASK8_PROVIDER_RECOVERY_DISABLED');end if;
end$$;
create function saas_provider_recovery_test.payload(p_operation text,p_payload jsonb)returns void language plpgsql set search_path=pg_catalog as $$
begin
 if p_operation is null or p_operation not in('unknown.resolve','hold.disposition')then perform saas_provider_recovery_test.fail('TASK8_PROVIDER_RECOVERY_OPERATION_INVALID');end if;
 perform saas_billing_test.shape(p_payload,case when p_operation='unknown.resolve'then array['tenantId','intentId','providerSubscriptionId','reason']else array['tenantId','holdId','disposition','reason']end);
 if jsonb_typeof(p_payload->'tenantId')is distinct from'string'or p_payload->>'tenantId'!~'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
 or jsonb_typeof(p_payload->'reason')is distinct from'string'or length(btrim(p_payload->>'reason'))not between 8 and 500
 or jsonb_typeof(p_payload->(case when p_operation='unknown.resolve'then'intentId'else'holdId'end))is distinct from'string'
 or(p_payload->>(case when p_operation='unknown.resolve'then'intentId'else'holdId'end))!~'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
 or(p_operation='unknown.resolve'and(jsonb_typeof(p_payload->'providerSubscriptionId')is distinct from'string'or p_payload->>'providerSubscriptionId'!~'^sub_[A-Za-z0-9]{1,80}$'))
 or(p_operation='hold.disposition'and(p_payload->>'disposition'is null or p_payload->>'disposition'not in('retain_hold','external_action_required','linked_invoice_recorded')))
 then perform saas_provider_recovery_test.fail('TASK8_PROVIDER_RECOVERY_PAYLOAD_INVALID');end if;
end$$;
create function saas_provider_recovery_test.issue_stepup(p_session uuid,p_version bigint,p_operation text,p_payload jsonb)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_actor bigint;v_token text;v_until timestamptz;
begin
 perform saas_provider_recovery_test.gate();perform saas_provider_recovery_test.payload(p_operation,p_payload);
 v_actor:=saas_control.authorize(p_session,p_version,case when p_operation='unknown.resolve'then'provider_test.recovery.resolve'else'provider_test.recovery.dispose'end,(p_payload->>'tenantId')::uuid);
 v_token:=encode(sha256(convert_to(gen_random_uuid()::text||gen_random_uuid()::text,'UTF8')),'hex');v_until:=clock_timestamp()+interval'5 minutes';
 insert into saas_provider_recovery_test.proofs values(encode(sha256(convert_to(v_token,'UTF8')),'hex'),p_session,p_version,v_actor,p_operation,saas_control.digest(p_payload),v_until,null);
 return jsonb_build_object('token',v_token,'expiresAt',v_until);
end$$;
create function saas_provider_recovery_test.consume(p_session uuid,p_version bigint,p_actor bigint,p_operation text,p_payload jsonb,p_proof text)returns void
language plpgsql set search_path=pg_catalog as $$
begin
 update saas_provider_recovery_test.proofs set consumed_at=clock_timestamp()where token_digest=encode(sha256(convert_to(coalesce(p_proof,''),'UTF8')),'hex')
 and session_id=p_session and session_version=p_version and actor_id=p_actor and operation=p_operation and payload_digest=saas_control.digest(p_payload)
 and consumed_at is null and expires_at>clock_timestamp();
 if not found then perform saas_provider_recovery_test.fail('TASK8_PROVIDER_RECOVERY_STEPUP_INVALID');end if;
end$$;
create function saas_provider_recovery_test.source(p_intent uuid)returns jsonb language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('intent',to_jsonb(i),'binding',to_jsonb(b),'mapping',to_jsonb(m),'target',to_jsonb(t),
  'runtimeConfig',(select to_jsonb(c)from saas_control.runtime_config c where singleton),
  'providerSettings',(select to_jsonb(c)from saas_billing_test.settings c where singleton),
  'recoverySettings',(select to_jsonb(c)from saas_provider_recovery_test.settings c where singleton))
 from saas_billing_test.intents i join saas_billing_test.bindings b on b.id=i.binding_id
 join saas_billing_test.plan_mappings m on m.id=i.plan_mapping_id
 left join saas_billing_test.intents t on t.id=i.target_intent_id where i.id=p_intent
$$;
create function saas_provider_recovery_test.receipt(p_request uuid,p_duplicate boolean)returns jsonb language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('requestId',r.id,'intentId',r.intent_id,'state',case when r.state='pending'and r.expires_at<=clock_timestamp()then'expired'else r.state end,
  'reasonCode',d.reason_code,'providerSubscriptionId',d.provider_subscription_id,'mode','test','fundsMoved',false,'entitlementsChanged',false,
  'productionActivation',false,'duplicate',p_duplicate)
 from saas_provider_recovery_test.requests r left join saas_provider_recovery_test.decisions d on d.request_id=r.id where r.id=p_request
$$;
create function saas_provider_recovery_test.context(p_request uuid,p_duplicate boolean)returns jsonb language sql stable set search_path=pg_catalog as $$
 select case when r.state='pending'and r.expires_at>clock_timestamp()then r.context||jsonb_build_object('requestId',r.id,'fence',r.fence,'expiresAt',r.expires_at,
  'state','pending','duplicate',p_duplicate,'mode','test')else saas_provider_recovery_test.receipt(r.id,p_duplicate)end
 from saas_provider_recovery_test.requests r where r.id=p_request
$$;
create function saas_provider_recovery_test.prepare_unknown(p_session uuid,p_version bigint,p_payload jsonb,p_key text,p_proof text)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_actor bigint;v_i saas_billing_test.intents;v_b saas_billing_test.bindings;v_m saas_billing_test.plan_mappings;v_r saas_provider_recovery_test.requests;v_context jsonb;v_source jsonb;
begin
 perform saas_provider_recovery_test.gate();perform saas_provider_recovery_test.payload('unknown.resolve',p_payload);
 v_actor:=saas_control.authorize(p_session,p_version,'provider_test.recovery.resolve',(p_payload->>'tenantId')::uuid);
 if p_key is null or p_key!~'^[A-Za-z0-9._:-]{8,120}$'then perform saas_provider_recovery_test.fail('TASK8_PROVIDER_RECOVERY_KEY_INVALID');end if;
 perform pg_advisory_xact_lock(hashtextextended('task8-provider-recovery:'||v_actor::text||':'||p_key,0));
 select * into v_r from saas_provider_recovery_test.requests where actor_id=v_actor and idempotency_key=p_key for update;
 if found then
  if v_r.payload_digest<>saas_control.digest(p_payload)or v_r.session_id<>p_session or v_r.session_version<>p_version then perform saas_provider_recovery_test.fail('TASK8_PROVIDER_RECOVERY_IDEMPOTENCY_CONFLICT');end if;
  if v_r.state='pending'and v_r.expires_at>clock_timestamp()then
   select * into v_i from saas_billing_test.intents where id=v_r.intent_id for share;
   perform 1 from saas_billing_test.bindings where id=v_i.binding_id for share;
   perform 1 from saas_billing_test.intents where id=v_i.target_intent_id for share;
   if v_i.state is distinct from'unknown'or saas_control.digest(saas_provider_recovery_test.source(v_r.intent_id))is distinct from v_r.source_digest
   then perform saas_provider_recovery_test.fail('TASK8_PROVIDER_RECOVERY_SOURCE_CHANGED');end if;
  end if;
  return saas_provider_recovery_test.context(v_r.id,true);
 end if;
 select * into v_i from saas_billing_test.intents where id=(p_payload->>'intentId')::uuid and tenant_id=(p_payload->>'tenantId')::uuid for update;
 if not found then perform saas_provider_recovery_test.fail('TASK8_PROVIDER_RECOVERY_INTENT_NOT_FOUND');end if;
 if v_i.state='dispatching'and v_i.lease_until<=clock_timestamp()then perform saas_billing_test.dispatch_claim(v_i.id);select * into v_i from saas_billing_test.intents where id=v_i.id;end if;
 if v_i.state<>'unknown'then perform saas_provider_recovery_test.fail('TASK8_PROVIDER_RECOVERY_UNKNOWN_REQUIRED');end if;
 select * into v_b from saas_billing_test.bindings where id=v_i.binding_id and enabled and mode='test'for share;
 if not found then perform saas_provider_recovery_test.fail('TASK8_PROVIDER_RECOVERY_BINDING_DISABLED');end if;
 select * into v_m from saas_billing_test.plan_mappings where id=v_i.plan_mapping_id and binding_id=v_b.id;
 if not found or(v_i.operation='cancel'and v_i.provider_subscription_id is distinct from p_payload->>'providerSubscriptionId')then perform saas_provider_recovery_test.fail('TASK8_PROVIDER_RECOVERY_ENTITY_MISMATCH');end if;
 perform saas_provider_recovery_test.consume(p_session,p_version,v_actor,'unknown.resolve',p_payload,p_proof);
 v_source:=saas_provider_recovery_test.source(v_i.id);
 v_context:=jsonb_build_object('intentId',v_i.id,'operation',v_i.operation,'accountId',v_b.account_id,'credentialVersion',v_b.credential_version,
  'providerPlanId',v_m.provider_plan_id,'providerSubscriptionId',p_payload->>'providerSubscriptionId','expectedAttemptId',coalesce(v_i.target_intent_id,v_i.id),
  'totalCount',v_i.total_count,'amountMinor',v_i.terms->'totalMinor','currency',v_i.terms->'currency','billingInterval',v_i.terms->'interval');
 insert into saas_provider_recovery_test.requests(tenant_id,intent_id,session_id,session_version,actor_id,idempotency_key,payload,payload_digest,source_digest,context,fence,expires_at)
 values(v_i.tenant_id,v_i.id,p_session,p_version,v_actor,p_key,p_payload,saas_control.digest(p_payload),saas_control.digest(v_source),v_context,gen_random_uuid(),clock_timestamp()+interval'60 seconds')returning * into v_r;
 insert into saas_provider_recovery_test.audit(tenant_id,actor_id,request_id,action)values(v_i.tenant_id,v_actor,v_r.id,'request.prepared');
 return saas_provider_recovery_test.context(v_r.id,false);
end$$;
create function saas_provider_recovery_test.finish_unknown(p_session uuid,p_version bigint,p_request uuid,p_fence uuid,p_observation jsonb)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_r saas_provider_recovery_test.requests;v_i saas_billing_test.intents;v_actor bigint;v_code text;v_observed timestamptz;v_subscription jsonb;v_plan jsonb;v_digest text;v_outcome text:='held';v_existing saas_provider_recovery_test.decisions;
begin
 perform saas_provider_recovery_test.gate();select * into v_r from saas_provider_recovery_test.requests where id=p_request for update;
 if not found then perform saas_provider_recovery_test.fail('TASK8_PROVIDER_RECOVERY_REQUEST_NOT_FOUND');end if;
 v_actor:=saas_control.authorize(p_session,p_version,'provider_test.recovery.resolve',v_r.tenant_id);
 if v_r.actor_id<>v_actor or v_r.session_id<>p_session or v_r.session_version<>p_version or v_r.fence is distinct from p_fence
 then perform saas_provider_recovery_test.fail('TASK8_PROVIDER_RECOVERY_REQUEST_BINDING_MISMATCH');end if;
 perform saas_billing_test.shape(p_observation,array['kind'],array['code','accountId','credentialVersion','observedAt','subscription','plan']);v_digest:=saas_control.digest(p_observation);
 if v_r.state<>'pending'then
  select * into v_existing from saas_provider_recovery_test.decisions where request_id=v_r.id;
  if not found or v_existing.evidence_digest<>v_digest then perform saas_provider_recovery_test.fail('TASK8_PROVIDER_RECOVERY_FINISH_CONFLICT');end if;
  return saas_provider_recovery_test.receipt(v_r.id,true);
 end if;
 if v_r.expires_at<=clock_timestamp()then perform saas_provider_recovery_test.fail('TASK8_PROVIDER_RECOVERY_REQUEST_EXPIRED');end if;
 select * into v_i from saas_billing_test.intents where id=v_r.intent_id for update;
 perform 1 from saas_billing_test.bindings where id=v_i.binding_id for share;
 perform 1 from saas_billing_test.intents where id=v_i.target_intent_id for share;
 -- These locks retain the exact grant and source/binding until the atomic
 -- decision, source transition and two audit inserts commit.
 perform 1 from saas_control.admin_grants where admin_user_id=v_actor and action in('provider_test.recovery.resolve','*')
  and(tenant_id is null or tenant_id=v_r.tenant_id)and revoked_at is null and(expires_at is null or expires_at>clock_timestamp())for share;
 perform saas_control.authorize(p_session,p_version,'provider_test.recovery.resolve',v_r.tenant_id);
 if not found or v_i.state<>'unknown'or saas_control.digest(saas_provider_recovery_test.source(v_i.id))is distinct from v_r.source_digest then v_code:='TASK8_PROVIDER_RECOVERY_SOURCE_CHANGED';
 elsif p_observation->>'kind'='unavailable'then
  perform saas_billing_test.shape(p_observation,array['kind','code']);
  if p_observation->>'code'is null or p_observation->>'code'not in('TASK8_PROVIDER_RECOVERY_READ_UNAVAILABLE','TASK8_PROVIDER_RECOVERY_ENTITY_MISMATCH')then perform saas_provider_recovery_test.fail('TASK8_PROVIDER_RECOVERY_OBSERVATION_INVALID');end if;
  v_code:=p_observation->>'code';
 elsif p_observation->>'kind'='observed'then
  begin
   perform saas_billing_test.shape(p_observation,array['kind','accountId','credentialVersion','observedAt','subscription','plan']);
   v_subscription:=p_observation->'subscription';v_plan:=p_observation->'plan';perform saas_billing_test.valid_subscription(v_subscription);
   perform saas_billing_test.shape(v_plan,array['id','name','amountMinor','currency','interval','billingInterval'],array['entity']);
   v_observed:=(p_observation->>'observedAt')::timestamptz;
   if jsonb_typeof(p_observation->'observedAt')is distinct from'string'or p_observation->>'observedAt'!~'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'
    or v_observed>clock_timestamp()+interval'1 second'or v_observed<clock_timestamp()-interval'30 seconds'or v_observed<v_r.created_at-interval'1 second'
    or p_observation->>'accountId'is distinct from v_r.context->>'accountId'or p_observation->>'credentialVersion'is distinct from v_r.context->>'credentialVersion'
    or v_subscription->>'id'is distinct from v_r.context->>'providerSubscriptionId'or v_subscription->>'attemptId'is distinct from v_r.context->>'expectedAttemptId'
    or v_subscription->>'planId'is distinct from v_r.context->>'providerPlanId'or v_subscription->'totalCount'is distinct from v_r.context->'totalCount'
    or v_plan->>'id'is distinct from v_r.context->>'providerPlanId'or v_plan->'amountMinor'is distinct from v_r.context->'amountMinor'
    or v_plan->>'currency'is distinct from'INR'or v_plan->>'interval'is distinct from v_r.context->>'billingInterval'
    or v_plan->>'billingInterval'is distinct from'1'or jsonb_typeof(v_plan->'billingInterval')is distinct from'number'
    or jsonb_typeof(v_plan->'amountMinor')is distinct from'number'or(v_plan?'entity'and v_plan->>'entity'is distinct from'plan')
   then v_code:='TASK8_PROVIDER_RECOVERY_ENTITY_MISMATCH';
   elsif v_i.operation='cancel'and v_subscription->>'status'<>'cancelled'then v_code:='TASK8_PROVIDER_RECOVERY_CANCELLATION_UNCONFIRMED';
   elsif exists(select from saas_billing_test.intents i where i.account_id=v_i.account_id and i.provider_subscription_id=v_subscription->>'id'and i.operation='initiate'and i.id<>coalesce(v_i.target_intent_id,v_i.id))
   then v_code:='TASK8_PROVIDER_RECOVERY_ENTITY_MISMATCH';
   else v_code:=case when v_i.operation='initiate'then'TASK8_PROVIDER_RECOVERY_BINDING_CONFIRMED'else'TASK8_PROVIDER_RECOVERY_CANCELLATION_CONFIRMED'end;v_outcome:='resolved';end if;
  exception when others then v_code:='TASK8_PROVIDER_RECOVERY_ENTITY_MISMATCH';v_outcome:='held';v_observed:=null;
  end;
 else perform saas_provider_recovery_test.fail('TASK8_PROVIDER_RECOVERY_OBSERVATION_INVALID');end if;
 if v_outcome='resolved'then
  update saas_billing_test.intents set state='bound',provider_subscription_id=v_subscription->>'id',fence=null,lease_until=null,updated_at=clock_timestamp()where id=v_i.id;
  insert into saas_billing_test.audit(intent_id,actor_id,action)values(v_i.id,v_actor,'dispatch.bound');
 end if;
 insert into saas_provider_recovery_test.decisions(request_id,tenant_id,intent_id,actor_id,outcome,reason_code,provider_subscription_id,evidence_digest,observed_at)
 values(v_r.id,v_r.tenant_id,v_r.intent_id,v_actor,v_outcome,v_code,case when v_outcome='resolved'then v_subscription->>'id'else null end,v_digest,v_observed);
 update saas_provider_recovery_test.requests set state=v_outcome where id=v_r.id;
 insert into saas_provider_recovery_test.audit(tenant_id,actor_id,request_id,action)values(v_r.tenant_id,v_actor,v_r.id,'request.'||v_outcome);
 return saas_provider_recovery_test.receipt(v_r.id,false);
end$$;
create function saas_provider_recovery_test.dispose_hold(p_session uuid,p_version bigint,p_payload jsonb,p_key text,p_proof text)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_actor bigint;v_h saas_billing_projection_test.holds;v_d saas_provider_recovery_test.hold_dispositions;v_invoice uuid;
begin
 perform saas_provider_recovery_test.gate();perform saas_provider_recovery_test.payload('hold.disposition',p_payload);
 v_actor:=saas_control.authorize(p_session,p_version,'provider_test.recovery.dispose',(p_payload->>'tenantId')::uuid);
 if p_key is null or p_key!~'^[A-Za-z0-9._:-]{8,120}$'then perform saas_provider_recovery_test.fail('TASK8_PROVIDER_RECOVERY_KEY_INVALID');end if;
 perform pg_advisory_xact_lock(hashtextextended('task8-provider-hold-disposition:'||v_actor::text||':'||p_key,0));
 select * into v_d from saas_provider_recovery_test.hold_dispositions where actor_id=v_actor and idempotency_key=p_key;
 if found then
  if v_d.payload_digest<>saas_control.digest(p_payload)or v_d.session_id<>p_session or v_d.session_version<>p_version then perform saas_provider_recovery_test.fail('TASK8_PROVIDER_RECOVERY_IDEMPOTENCY_CONFLICT');end if;
 else
  select * into v_h from saas_billing_projection_test.holds where id=(p_payload->>'holdId')::uuid and tenant_id=(p_payload->>'tenantId')::uuid;
  if not found then perform saas_provider_recovery_test.fail('TASK8_PROVIDER_RECOVERY_HOLD_NOT_FOUND');end if;
  if p_payload->>'disposition'='linked_invoice_recorded'then
   select p.canonical_invoice_id into v_invoice from saas_billing_projection_test.periods p join saas_billing_projection_test.captures c on c.id=p.capture_id
    join saas_control.invoices i on i.id=p.canonical_invoice_id and i.tenant_id=c.tenant_id and i.contract_id=c.contract_id
    where c.id=v_h.capture_id and c.tenant_id=v_h.tenant_id and c.contract_id=v_h.contract_id;
   if not found then perform saas_provider_recovery_test.fail('TASK8_PROVIDER_RECOVERY_LINKED_INVOICE_REQUIRED');end if;
  end if;
  perform saas_provider_recovery_test.consume(p_session,p_version,v_actor,'hold.disposition',p_payload,p_proof);
  insert into saas_provider_recovery_test.hold_dispositions(tenant_id,hold_id,session_id,session_version,actor_id,idempotency_key,payload_digest,disposition,canonical_invoice_id,source_digest,reason)
  values(v_h.tenant_id,v_h.id,p_session,p_version,v_actor,p_key,saas_control.digest(p_payload),p_payload->>'disposition',v_invoice,saas_control.digest(to_jsonb(v_h)),p_payload->>'reason')returning * into v_d;
  insert into saas_provider_recovery_test.audit(tenant_id,actor_id,disposition_id,action)values(v_h.tenant_id,v_actor,v_d.id,'hold.disposition');
 end if;
 return jsonb_build_object('dispositionId',v_d.id,'holdId',v_d.hold_id,'disposition',v_d.disposition,'invoiceId',v_d.canonical_invoice_id,
  'mode','test','fundsMoved',false,'entitlementsChanged',false,'holdReleased',false,'productionActivation',false);
end$$;
create function saas_provider_recovery_test.read_request(p_session uuid,p_version bigint,p_tenant uuid,p_request uuid)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
begin
 perform saas_provider_recovery_test.gate();perform saas_control.authorize(p_session,p_version,'provider_test.recovery.read',p_tenant);
 if not exists(select from saas_provider_recovery_test.requests where id=p_request and tenant_id=p_tenant)then perform saas_provider_recovery_test.fail('TASK8_PROVIDER_RECOVERY_REQUEST_NOT_FOUND');end if;
 return saas_provider_recovery_test.receipt(p_request,false);
end$$;
create function saas_provider_recovery_test.immutable()returns trigger language plpgsql set search_path=pg_catalog as $$
begin perform saas_provider_recovery_test.fail('TASK8_PROVIDER_RECOVERY_IMMUTABLE');return null;end$$;
create function saas_provider_recovery_test.request_immutable_fields()returns trigger language plpgsql set search_path=pg_catalog as $$
begin
 if tg_op='DELETE'or(to_jsonb(new)-'state')is distinct from(to_jsonb(old)-'state')or old.state<>'pending'
 then perform saas_provider_recovery_test.fail('TASK8_PROVIDER_RECOVERY_IMMUTABLE');end if;return new;
end$$;
create trigger recovery_decision_immutable before update or delete on saas_provider_recovery_test.decisions for each row execute function saas_provider_recovery_test.immutable();
create trigger recovery_disposition_immutable before update or delete on saas_provider_recovery_test.hold_dispositions for each row execute function saas_provider_recovery_test.immutable();
create trigger recovery_audit_immutable before update or delete on saas_provider_recovery_test.audit for each row execute function saas_provider_recovery_test.immutable();
create trigger recovery_request_immutable before update or delete on saas_provider_recovery_test.requests for each row execute function saas_provider_recovery_test.request_immutable_fields();
do $ownership$declare r record;begin
 for r in select c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='saas_provider_recovery_test'and c.relkind='r'loop
  execute format('revoke all on table saas_provider_recovery_test.%I from public,anon,authenticated,service_role,app_tenant_runtime',r.relname);
  execute format('alter table saas_provider_recovery_test.%I enable row level security',r.relname);
  execute format('alter table saas_provider_recovery_test.%I force row level security',r.relname);
  execute format('create policy recovery_owner on saas_provider_recovery_test.%I to saas_control_owner using(true)with check(true)',r.relname);
  execute format('alter table saas_provider_recovery_test.%I owner to saas_control_owner',r.relname);
 end loop;
 for r in select p.oid::regprocedure identity from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='saas_provider_recovery_test'loop
  execute format('revoke all on function %s from public,anon,authenticated,service_role,app_tenant_runtime',r.identity);
  execute format('alter function %s owner to saas_control_owner',r.identity);
 end loop;
end$ownership$;
alter schema saas_provider_recovery_test owner to saas_control_owner;
grant usage on schema saas_provider_recovery_test to app_tenant_runtime;
grant execute on function saas_provider_recovery_test.issue_stepup(uuid,bigint,text,jsonb),
 saas_provider_recovery_test.prepare_unknown(uuid,bigint,jsonb,text,text),
 saas_provider_recovery_test.finish_unknown(uuid,bigint,uuid,uuid,jsonb),
 saas_provider_recovery_test.dispose_hold(uuid,bigint,jsonb,text,text),
 saas_provider_recovery_test.read_request(uuid,bigint,uuid,uuid)to app_tenant_runtime;
commit;
