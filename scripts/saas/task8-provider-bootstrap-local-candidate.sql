-- Guarded synthetic candidate only. No accepted object definitions are replaced.
begin;
set local lock_timeout='2s';set local statement_timeout='30s';set local search_path=pg_catalog;
do $guard$begin
 if current_database()!~'^task8_disposable_provider_[0-9]{13}_[0-9a-f]{8}$'
 or current_setting('app.task8_disposable',true)is distinct from'task8_synthetic_only'
 or current_setting('port')<>'55458'or current_setting('listen_addresses')<>'127.0.0.1'
 or current_user<>'postgres'or not exists(select from pg_roles where rolname=current_user and rolsuper)
 or to_regnamespace('saas_provider_bootstrap_test')is not null
 or to_regprocedure('saas_billing_test.gate()')is null
 then raise exception 'TASK8_PROVIDER_BOOTSTRAP_LOCAL_DATABASE_REQUIRED';end if;
end$guard$;
create schema saas_provider_bootstrap_test;
revoke all on schema saas_provider_bootstrap_test from public,anon,authenticated,service_role,app_tenant_runtime;
create table saas_provider_bootstrap_test.settings(singleton boolean primary key default true check(singleton),enabled boolean not null default false,
 mode text not null default'test'check(mode='test'),production_activation boolean not null default false check(not production_activation));
insert into saas_provider_bootstrap_test.settings(singleton)values(true);
create table saas_provider_bootstrap_test.proofs(token_digest text primary key check(token_digest~'^[a-f0-9]{64}$'),session_id uuid not null,
 session_version bigint not null check(session_version>0),actor_id bigint not null check(actor_id>0),operation text not null,
 payload_digest text not null check(payload_digest~'^[a-f0-9]{64}$'),expires_at timestamptz not null,consumed_at timestamptz);
-- Session/actor/plan references are checked snapshots, with no cross-parent FKs.
create table saas_provider_bootstrap_test.requests(id uuid primary key default gen_random_uuid(),tenant_id uuid not null,session_id uuid not null,
 session_version bigint not null check(session_version>0),actor_id bigint not null check(actor_id>0),operation text not null check(operation in('plan.create','plan.import','plan.resolve')),
 idempotency_key text not null check(idempotency_key~'^[A-Za-z0-9._:-]{8,120}$'),payload jsonb not null check(jsonb_typeof(payload)='object'),
 payload_digest text not null check(payload_digest~'^[a-f0-9]{64}$'),account_proof jsonb not null check(jsonb_typeof(account_proof)='object'),
 plan_snapshot jsonb not null check(jsonb_typeof(plan_snapshot)='object'),settings_digest text not null check(settings_digest~'^[a-f0-9]{64}$'),
 state text not null default'ready'check(state in('ready','working','bound','unknown','rejected','resolved')),fence uuid,lease_until timestamptz,
 created_at timestamptz not null default clock_timestamp(),updated_at timestamptz not null default clock_timestamp(),
 expires_at timestamptz not null default(clock_timestamp()+interval'24 hours'),unique(actor_id,idempotency_key));
create table saas_provider_bootstrap_test.results(request_id uuid primary key references saas_provider_bootstrap_test.requests(id),
 binding_id uuid,plan_mapping_id uuid,provider_plan_id text check(provider_plan_id~'^plan_[A-Za-z0-9]{1,80}$'),
 outcome text not null check(outcome in('bound','unknown','rejected')),evidence_digest text not null check(evidence_digest~'^[a-f0-9]{64}$'),
 created_at timestamptz not null default clock_timestamp(),check((outcome='bound')=(binding_id is not null and plan_mapping_id is not null and provider_plan_id is not null)));
create table saas_provider_bootstrap_test.audit(id uuid primary key default gen_random_uuid(),request_id uuid not null references saas_provider_bootstrap_test.requests(id),
 actor_id bigint not null check(actor_id>0),action text not null check(action in('prepared','claimed','bound','unknown','rejected','resolved')),
 created_at timestamptz not null default clock_timestamp());
create index bootstrap_discovery on saas_provider_bootstrap_test.requests(created_at,id)where state in('ready','working');
create function saas_provider_bootstrap_test.fail(p_code text)returns void language plpgsql set search_path=pg_catalog as $$begin raise exception using message=p_code,errcode='P0001';end$$;
create function saas_provider_bootstrap_test.gate()returns void language plpgsql set search_path=pg_catalog as $$begin
 if current_setting('transaction_isolation')<>'read committed'then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_FRESH_TRANSACTION_REQUIRED');end if;
 perform 1 from saas_control.runtime_config where singleton for share;perform 1 from saas_billing_test.settings where singleton for share;
 perform 1 from saas_provider_bootstrap_test.settings where singleton for share;perform saas_billing_test.gate();
 if not exists(select from saas_provider_bootstrap_test.settings where singleton and enabled and mode='test'and not production_activation)
 then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_DISABLED');end if;
end$$;
create function saas_provider_bootstrap_test.configuration()returns text language sql stable set search_path=pg_catalog as $$
 select saas_control.digest(jsonb_build_object('runtime',(select to_jsonb(s)from saas_control.runtime_config s where singleton),
 'provider',(select to_jsonb(s)from saas_billing_test.settings s where singleton),'bootstrap',(select to_jsonb(s)from saas_provider_bootstrap_test.settings s where singleton)))
$$;
create function saas_provider_bootstrap_test.payload(p_op text,p jsonb)returns void language plpgsql set search_path=pg_catalog as $$begin
 if p_op is null or p_op not in('plan.create','plan.import','plan.resolve')then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_OPERATION_INVALID');end if;
 perform saas_billing_test.shape(p,array['tenantId','planVersionId','totalCount','accountId','credentialVersion','accountProofRef','reason']
  ||case when p_op<>'plan.create'then array['providerPlanId']else array[]::text[]end||case when p_op='plan.resolve'then array['unknownRequestId']else array[]::text[]end);
 if exists(select from unnest(array['tenantId','planVersionId']||case when p_op='plan.resolve'then array['unknownRequestId']else array[]::text[]end)k
  where jsonb_typeof(p->k)is distinct from'string'or p->>k!~'^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$')
 or jsonb_typeof(p->'totalCount')is distinct from'number'or p->>'totalCount'!~'^[1-9][0-9]{0,3}$'or(p->>'totalCount')::int>1000
 or jsonb_typeof(p->'accountId')is distinct from'string'or p->>'accountId'!~'^acc_[A-Za-z0-9]{1,80}$'
 or jsonb_typeof(p->'credentialVersion')is distinct from'string'or p->>'credentialVersion'!~'^[A-Za-z0-9._-]{1,60}$'
 or jsonb_typeof(p->'accountProofRef')is distinct from'string'or p->>'accountProofRef'!~'^[A-Za-z0-9._:-]{8,120}$'
 or jsonb_typeof(p->'reason')is distinct from'string'or length(btrim(p->>'reason'))not between 8 and 500
 or(p_op<>'plan.create'and(jsonb_typeof(p->'providerPlanId')is distinct from'string'or p->>'providerPlanId'!~'^plan_[A-Za-z0-9]{1,80}$'))
 then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_PAYLOAD_INVALID');end if;
end$$;
create function saas_provider_bootstrap_test.account_proof(p jsonb,p_payload jsonb)returns void language plpgsql set search_path=pg_catalog as $$begin
 perform saas_billing_test.shape(p,array['accountId','credentialVersion','eventId','eventType','createdAt','bodyDigest','verifiedAt']);
 if p->>'accountId'is distinct from p_payload->>'accountId'or p->>'credentialVersion'is distinct from p_payload->>'credentialVersion'
 or jsonb_typeof(p->'eventId')is distinct from'string'or p->>'eventId'!~'^[A-Za-z0-9_-]{1,120}$'
 or jsonb_typeof(p->'eventType')is distinct from'string'or p->>'eventType'!~'^[a-z][a-z0-9_]{0,50}\.[a-z][a-z0-9_.]{0,70}$'
 or jsonb_typeof(p->'createdAt')is distinct from'number'or p->>'createdAt'!~'^[0-9]{1,12}$'
 or(p->>'createdAt')::bigint<extract(epoch from clock_timestamp())-86400 or(p->>'createdAt')::bigint>extract(epoch from clock_timestamp())+300
 or jsonb_typeof(p->'bodyDigest')is distinct from'string'or p->>'bodyDigest'!~'^[a-f0-9]{64}$'
 or jsonb_typeof(p->'verifiedAt')is distinct from'string'or p->>'verifiedAt'!~'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'
 or(p->>'verifiedAt')::timestamptz<clock_timestamp()-interval'30 seconds'or(p->>'verifiedAt')::timestamptz>clock_timestamp()+interval'1 second'
 then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_ACCOUNT_PROOF_INVALID');end if;
end$$;
create function saas_provider_bootstrap_test.receipt(p_id uuid,p_duplicate boolean)returns jsonb language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('requestId',r.id,'state',r.state,'bindingId',z.binding_id,'planMappingId',z.plan_mapping_id,'providerPlanId',z.provider_plan_id,
 'duplicate',p_duplicate,'bindingEnabled',false,'mode','test','fundsMoved',false,'entitlementsChanged',false,'productionActivation',false)
 from saas_provider_bootstrap_test.requests r left join saas_provider_bootstrap_test.results z on z.request_id=r.id where r.id=p_id
$$;
create function saas_provider_bootstrap_test.issue_stepup(p_session uuid,p_version bigint,p_op text,p_payload jsonb)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$declare actor bigint;token text;until_at timestamptz;begin
 perform saas_provider_bootstrap_test.gate();perform saas_provider_bootstrap_test.payload(p_op,p_payload);
 actor:=saas_control.authorize(p_session,p_version,'provider_test.bootstrap.'||p_op,(p_payload->>'tenantId')::uuid);
 token:=encode(sha256(convert_to(gen_random_uuid()::text||gen_random_uuid()::text,'UTF8')),'hex');until_at:=clock_timestamp()+interval'5 minutes';
 insert into saas_provider_bootstrap_test.proofs values(encode(sha256(convert_to(token,'UTF8')),'hex'),p_session,p_version,actor,p_op,saas_control.digest(p_payload),until_at,null);
 return jsonb_build_object('token',token,'expiresAt',until_at);
end$$;
create function saas_provider_bootstrap_test.prepare(p_session uuid,p_version bigint,p_op text,p_payload jsonb,p_key text,p_token text,p_account_proof jsonb)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$declare actor bigint;r saas_provider_bootstrap_test.requests;p saas_control.plan_versions;u saas_provider_bootstrap_test.requests;begin
 perform saas_provider_bootstrap_test.gate();perform saas_provider_bootstrap_test.payload(p_op,p_payload);
 actor:=saas_control.authorize(p_session,p_version,'provider_test.bootstrap.'||p_op,(p_payload->>'tenantId')::uuid);
 if p_key is null or p_key!~'^[A-Za-z0-9._:-]{8,120}$'then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_KEY_INVALID');end if;
 perform 1 from saas_control.tenant_lifecycle where tenant_id=(p_payload->>'tenantId')::uuid and state<>'archived'for share;
 if not found then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_CURRENT_TENANT_REQUIRED');end if;
 perform pg_advisory_xact_lock(hashtextextended('task8-bootstrap:'||actor::text||':'||p_key,0));
 select * into r from saas_provider_bootstrap_test.requests where actor_id=actor and idempotency_key=p_key for update;
 if found then
  if r.operation<>p_op or r.payload_digest<>saas_control.digest(p_payload)or r.session_id<>p_session or r.session_version<>p_version
  then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_IDEMPOTENCY_CONFLICT');end if;
  return saas_provider_bootstrap_test.receipt(r.id,true);
 end if;
 perform saas_provider_bootstrap_test.account_proof(p_account_proof,p_payload);
 select * into p from saas_control.plan_versions where id=(p_payload->>'planVersionId')::uuid and retired_at is null and tax_reviewed for share;
 if not found or p.amount_minor+floor((p.amount_minor::numeric*p.tax_bps+5000)/10000)::bigint not between 100 and 4294967295
 or(p.billing_interval='year'and(p_payload->>'totalCount')::int>100)then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_APPROVED_TERMS_REQUIRED');end if;
 if p_op='plan.resolve'then
  select * into u from saas_provider_bootstrap_test.requests where id=(p_payload->>'unknownRequestId')::uuid for update;
  if not found or u.operation<>'plan.create'or u.state<>'unknown'or u.tenant_id<>(p_payload->>'tenantId')::uuid
  or(u.payload-array['providerPlanId','unknownRequestId','reason','accountProofRef'])is distinct from(p_payload-array['providerPlanId','unknownRequestId','reason','accountProofRef'])
  or u.plan_snapshot is distinct from saas_control.plan_projection(p)then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_UNKNOWN_SOURCE_MISMATCH');end if;
 end if;
 update saas_provider_bootstrap_test.proofs set consumed_at=clock_timestamp()where token_digest=encode(sha256(convert_to(coalesce(p_token,''),'UTF8')),'hex')
  and session_id=p_session and session_version=p_version and actor_id=actor and operation=p_op and payload_digest=saas_control.digest(p_payload)and consumed_at is null and expires_at>clock_timestamp();
 if not found then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_STEPUP_INVALID');end if;
 insert into saas_provider_bootstrap_test.requests(tenant_id,session_id,session_version,actor_id,operation,idempotency_key,payload,payload_digest,account_proof,plan_snapshot,settings_digest)
 values((p_payload->>'tenantId')::uuid,p_session,p_version,actor,p_op,p_key,p_payload,saas_control.digest(p_payload),p_account_proof,saas_control.plan_projection(p),saas_provider_bootstrap_test.configuration())returning * into r;
 insert into saas_provider_bootstrap_test.audit(request_id,actor_id,action)values(r.id,actor,'prepared');return saas_provider_bootstrap_test.receipt(r.id,false);
end$$;
create function saas_provider_bootstrap_test.claim(p_id uuid)returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare r saas_provider_bootstrap_test.requests;p saas_control.plan_versions;begin
 perform saas_provider_bootstrap_test.gate();select * into r from saas_provider_bootstrap_test.requests where id=p_id for update;
 if not found then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_NOT_FOUND');end if;
 -- Expiry only records uncertainty; it cannot dispatch or create a binding.
 -- It must still work after the initiating session/grant is revoked so a new
 -- independently authorized review can resolve the orphaned POST later.
 if r.state='working'and r.lease_until<=clock_timestamp()then
  update saas_provider_bootstrap_test.requests set state='unknown',fence=null,lease_until=null,updated_at=clock_timestamp()where id=r.id;
  insert into saas_provider_bootstrap_test.results(request_id,outcome,evidence_digest)values(r.id,'unknown',saas_control.digest(jsonb_build_object('code','LEASE_EXPIRED')));
  insert into saas_provider_bootstrap_test.audit(request_id,actor_id,action)values(r.id,r.actor_id,'unknown');return saas_provider_bootstrap_test.receipt(r.id,false);
 end if;
 perform saas_control.authorize(r.session_id,r.session_version,'provider_test.bootstrap.'||r.operation,r.tenant_id);
 if r.state<>'ready'then return saas_provider_bootstrap_test.receipt(r.id,true);end if;
 perform 1 from saas_control.tenant_lifecycle where tenant_id=r.tenant_id and state<>'archived'for share;
 if not found then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_CURRENT_TENANT_REQUIRED');end if;
 select * into p from saas_control.plan_versions where id=(r.payload->>'planVersionId')::uuid and retired_at is null and tax_reviewed for share;
 if r.expires_at<=clock_timestamp()or not found or saas_control.plan_projection(p)is distinct from r.plan_snapshot or r.settings_digest<>saas_provider_bootstrap_test.configuration()
 then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_SOURCE_CHANGED');end if;
 update saas_provider_bootstrap_test.requests set state='working',fence=gen_random_uuid(),lease_until=clock_timestamp()+interval'60 seconds',updated_at=clock_timestamp()where id=p_id returning * into r;
 insert into saas_provider_bootstrap_test.audit(request_id,actor_id,action)values(r.id,r.actor_id,'claimed');
 return jsonb_build_object('requestId',r.id,'state','working','fence',r.fence,'leaseUntil',r.lease_until,'operation',r.operation,'payload',r.payload,'accountProof',r.account_proof,
 'name',btrim(p.name),'amountMinor',p.amount_minor+floor((p.amount_minor::numeric*p.tax_bps+5000)/10000)::bigint,'billingInterval',p.billing_interval,'mode','test');
end$$;
create function saas_provider_bootstrap_test.finish(p_id uuid,p_fence uuid,p_state text,p_observation jsonb)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$declare r saas_provider_bootstrap_test.requests;p saas_control.plan_versions;u saas_provider_bootstrap_test.requests;
 b saas_billing_test.bindings;m saas_billing_test.plan_mappings;v_plan jsonb;v_proof jsonb;v_digest text;v_z saas_provider_bootstrap_test.results;begin
 perform saas_provider_bootstrap_test.gate();select * into r from saas_provider_bootstrap_test.requests where id=p_id for update;
 if not found then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_NOT_FOUND');end if;
 perform saas_control.authorize(r.session_id,r.session_version,'provider_test.bootstrap.'||r.operation,r.tenant_id);
 if p_state is null or p_state not in('bound','unknown','rejected')then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_STATE_INVALID');end if;
 v_digest:=saas_control.digest(p_observation);
 if r.state<>'working'then
  select * into v_z from saas_provider_bootstrap_test.results where request_id=r.id;
  if not found or v_z.outcome<>p_state or v_z.evidence_digest<>v_digest then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_FINISH_CONFLICT');end if;
  return saas_provider_bootstrap_test.receipt(r.id,true);
 end if;
 if r.fence is distinct from p_fence or r.lease_until<=clock_timestamp()or r.expires_at<=clock_timestamp()then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_LEASE_STALE');end if;
 if p_state='bound'then
  perform 1 from saas_control.tenant_lifecycle where tenant_id=r.tenant_id and state<>'archived'for share;
  if not found then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_CURRENT_TENANT_REQUIRED');end if;
  perform saas_billing_test.shape(p_observation,array['accountProof','observedAt','accountId','credentialVersion','plan']);
  v_proof:=p_observation->'accountProof';perform saas_provider_bootstrap_test.account_proof(v_proof,r.payload);
  if(v_proof-'verifiedAt')is distinct from(r.account_proof-'verifiedAt')then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_ACCOUNT_PROOF_CHANGED');end if;
  select * into p from saas_control.plan_versions where id=(r.payload->>'planVersionId')::uuid and retired_at is null and tax_reviewed for share;
  if not found or saas_control.plan_projection(p)is distinct from r.plan_snapshot or r.settings_digest<>saas_provider_bootstrap_test.configuration()
  then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_SOURCE_CHANGED');end if;
  v_plan:=p_observation->'plan';perform saas_billing_test.shape(v_plan,array['id','entity','name','amountMinor','currency','interval','billingInterval']);
  if jsonb_typeof(p_observation->'observedAt')is distinct from'string'or p_observation->>'observedAt'!~'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'
  or(p_observation->>'observedAt')::timestamptz<clock_timestamp()-interval'30 seconds'or(p_observation->>'observedAt')::timestamptz>clock_timestamp()+interval'1 second'
  or(p_observation->>'observedAt')::timestamptz<r.updated_at-interval'1 second'
  or p_observation->>'accountId'is distinct from r.payload->>'accountId'or p_observation->>'credentialVersion'is distinct from r.payload->>'credentialVersion'
  or v_plan->>'id'is null or v_plan->>'id'!~'^plan_[A-Za-z0-9]{1,80}$'or v_plan->>'entity'is distinct from'plan'
  or(r.operation<>'plan.create'and v_plan->>'id'is distinct from r.payload->>'providerPlanId')or v_plan->>'name'is distinct from btrim(p.name)
  or v_plan->'amountMinor'is distinct from to_jsonb(p.amount_minor+floor((p.amount_minor::numeric*p.tax_bps+5000)/10000)::bigint)
  or v_plan->>'currency'is distinct from'INR'or v_plan->>'interval'is distinct from p.billing_interval or v_plan->'billingInterval'is distinct from'1'::jsonb
  then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_PLAN_MISMATCH');end if;
  if r.operation='plan.resolve'then
   select * into u from saas_provider_bootstrap_test.requests where id=(r.payload->>'unknownRequestId')::uuid for update;
   if not found or u.state<>'unknown'or u.operation<>'plan.create'or u.tenant_id<>r.tenant_id or u.plan_snapshot is distinct from r.plan_snapshot
   or(u.payload-array['providerPlanId','unknownRequestId','reason','accountProofRef'])is distinct from(r.payload-array['providerPlanId','unknownRequestId','reason','accountProofRef'])
   then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_UNKNOWN_SOURCE_MISMATCH');end if;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('task8-bootstrap-account:'||(r.payload->>'accountId')||':'||(r.payload->>'credentialVersion'),0));
  select * into b from saas_billing_test.bindings where account_id=r.payload->>'accountId'and credential_version=r.payload->>'credentialVersion'for update;
  if found and(b.mode<>'test'or b.enabled)then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_DISABLED_BINDING_REQUIRED');end if;
  if not found then insert into saas_billing_test.bindings(account_id,credential_version)values(r.payload->>'accountId',r.payload->>'credentialVersion')returning * into b;end if;
  if exists(select from saas_billing_test.plan_mappings where binding_id=b.id and(provider_plan_id=v_plan->>'id'or plan_version_id=p.id)
   and(plan_version_id<>p.id or provider_plan_id<>v_plan->>'id'or total_count<>(r.payload->>'totalCount')::int))
  then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_MAPPING_CONFLICT');end if;
  select * into m from saas_billing_test.plan_mappings where binding_id=b.id and provider_plan_id=v_plan->>'id';
  if found then
   if m.plan_version_id<>p.id or m.provider_plan_id<>v_plan->>'id'or m.total_count<>(r.payload->>'totalCount')::int
   then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_MAPPING_CONFLICT');end if;
  else insert into saas_billing_test.plan_mappings(binding_id,plan_version_id,provider_plan_id,total_count)values(b.id,p.id,v_plan->>'id',(r.payload->>'totalCount')::int)returning * into m;end if;
 else
  perform saas_billing_test.shape(p_observation,array['code']);
  if p_observation->>'code'not in('TASK8_PROVIDER_BOOTSTRAP_CREATE_UNKNOWN','TASK8_PROVIDER_BOOTSTRAP_PRECHECK_REJECTED')or p_observation->>'code'is null
  then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_OBSERVATION_INVALID');end if;
 end if;
 insert into saas_provider_bootstrap_test.results(request_id,binding_id,plan_mapping_id,provider_plan_id,outcome,evidence_digest)
 values(r.id,b.id,m.id,case when p_state='bound'then v_plan->>'id'end,p_state,v_digest);
 update saas_provider_bootstrap_test.requests set state=p_state,fence=null,lease_until=null,updated_at=clock_timestamp()where id=r.id;
 insert into saas_provider_bootstrap_test.audit(request_id,actor_id,action)values(r.id,r.actor_id,p_state);
 if r.operation='plan.resolve'and p_state='bound'then
  update saas_provider_bootstrap_test.requests set state='resolved',updated_at=clock_timestamp()where id=u.id;
  insert into saas_provider_bootstrap_test.audit(request_id,actor_id,action)values(u.id,r.actor_id,'resolved');
 end if;
 return saas_provider_bootstrap_test.receipt(r.id,false);
end$$;
create function saas_provider_bootstrap_test.read_request(p_session uuid,p_version bigint,p_tenant uuid,p_id uuid)returns jsonb language plpgsql security definer set search_path=pg_catalog as $$begin
 perform saas_provider_bootstrap_test.gate();perform saas_control.authorize(p_session,p_version,'provider_test.bootstrap.read',p_tenant);
 if not exists(select from saas_provider_bootstrap_test.requests where id=p_id and tenant_id=p_tenant)then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_NOT_FOUND');end if;
 return saas_provider_bootstrap_test.receipt(p_id,false);
end$$;
create function saas_provider_bootstrap_test.discover(p_limit integer)returns jsonb language plpgsql security definer set search_path=pg_catalog as $$declare result jsonb;begin
 perform saas_provider_bootstrap_test.gate();if p_limit is null or p_limit not between 1 and 10 then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_LIMIT_INVALID');end if;
 select coalesce(jsonb_agg(x.id order by x.created_at,x.id),'[]'::jsonb)into result from(select id,created_at from saas_provider_bootstrap_test.requests
 where expires_at>clock_timestamp()and(state='ready'or(state='working'and lease_until<=clock_timestamp()))order by created_at,id limit p_limit)x;return result;
end$$;
create function saas_provider_bootstrap_test.immutable()returns trigger language plpgsql set search_path=pg_catalog as $$begin perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_IMMUTABLE');return null;end$$;
create function saas_provider_bootstrap_test.request_fields()returns trigger language plpgsql set search_path=pg_catalog as $$begin
 if tg_op='DELETE'or(to_jsonb(new)-array['state','fence','lease_until','updated_at'])is distinct from(to_jsonb(old)-array['state','fence','lease_until','updated_at'])
 then perform saas_provider_bootstrap_test.fail('TASK8_PROVIDER_BOOTSTRAP_IMMUTABLE');end if;return new;
end$$;
create trigger bootstrap_request_fields before update or delete on saas_provider_bootstrap_test.requests for each row execute function saas_provider_bootstrap_test.request_fields();
create trigger bootstrap_result_immutable before update or delete on saas_provider_bootstrap_test.results for each row execute function saas_provider_bootstrap_test.immutable();
create trigger bootstrap_audit_immutable before update or delete on saas_provider_bootstrap_test.audit for each row execute function saas_provider_bootstrap_test.immutable();
do $private$declare x record;begin
 for x in select relname from pg_class where relnamespace='saas_provider_bootstrap_test'::regnamespace and relkind='r'loop
  execute format('revoke all on table saas_provider_bootstrap_test.%I from public,anon,authenticated,service_role,app_tenant_runtime',x.relname);
  execute format('alter table saas_provider_bootstrap_test.%I enable row level security',x.relname);execute format('alter table saas_provider_bootstrap_test.%I force row level security',x.relname);
  execute format('create policy bootstrap_owner on saas_provider_bootstrap_test.%I to saas_control_owner using(true)with check(true)',x.relname);
  execute format('alter table saas_provider_bootstrap_test.%I owner to saas_control_owner',x.relname);
 end loop;
 for x in select oid::regprocedure identity from pg_proc where pronamespace='saas_provider_bootstrap_test'::regnamespace loop
  execute format('revoke all on function %s from public,anon,authenticated,service_role,app_tenant_runtime',x.identity);execute format('alter function %s owner to saas_control_owner',x.identity);
 end loop;
end$private$;
alter schema saas_provider_bootstrap_test owner to saas_control_owner;
grant usage on schema saas_provider_bootstrap_test to app_tenant_runtime;
grant execute on function saas_provider_bootstrap_test.issue_stepup(uuid,bigint,text,jsonb),saas_provider_bootstrap_test.prepare(uuid,bigint,text,jsonb,text,text,jsonb),
 saas_provider_bootstrap_test.claim(uuid),saas_provider_bootstrap_test.finish(uuid,uuid,text,jsonb),saas_provider_bootstrap_test.read_request(uuid,bigint,uuid,uuid),saas_provider_bootstrap_test.discover(integer)to app_tenant_runtime;
commit;
