-- LOCAL SYNTHETIC CANDIDATE ONLY. Not a Supabase installer. OFF/TEST only.
begin;
set local lock_timeout='2s';set local statement_timeout='30s';set local search_path=pg_catalog;
do $guard$begin
 if current_database()!~'^task8_disposable_provider_[0-9]{13}_[0-9a-f]{8}$'
 or current_setting('app.task8_disposable',true)is distinct from'task8_synthetic_only'
 or current_setting('port')<>'55458'or current_setting('listen_addresses')<>'127.0.0.1'
 or current_user<>'postgres'or not exists(select from pg_roles where rolname=current_user and rolsuper)
 or to_regnamespace('saas_provider_review_test')is not null
 or to_regclass('saas_billing_projection_test.holds')is null
 then raise exception 'TASK8_PROVIDER_REVIEW_LOCAL_DATABASE_REQUIRED';end if;
end $guard$;
create schema saas_provider_review_test;
revoke all on schema saas_provider_review_test from public,anon,authenticated,service_role,app_tenant_runtime;
grant usage,create on schema saas_provider_review_test to saas_control_owner;
create table saas_provider_review_test.settings(
 singleton boolean primary key default true check(singleton),enabled boolean not null default false,
 mode text not null default'test'check(mode='test'),production_activation boolean not null default false check(not production_activation)
);
insert into saas_provider_review_test.settings(singleton)values(true);
create table saas_provider_review_test.mandates(
 id uuid primary key default gen_random_uuid(),tenant_id uuid not null,intent_id uuid not null,contract_id uuid not null,
 binding_id uuid not null,account_id text not null,credential_version text not null,subscription_id text not null,
 payment_id text not null check(payment_id~'^pay_[A-Za-z0-9]{1,80}$'),
 signature_digest text not null check(signature_digest~'^[a-f0-9]{64}$'),verification_digest text not null check(verification_digest~'^[a-f0-9]{64}$'),
 actor_id bigint not null,created_at timestamptz not null default clock_timestamp(),unique(binding_id,payment_id),unique(intent_id,payment_id)
);
create table saas_provider_review_test.audit(
 id uuid primary key default gen_random_uuid(),tenant_id uuid not null,intent_id uuid not null,actor_id bigint not null,
 receipt_id uuid not null,action text not null check(action='mandate.signature_recorded'),created_at timestamptz not null default clock_timestamp()
);
create function saas_provider_review_test.fail(code text)returns void language plpgsql set search_path=pg_catalog as $$begin raise exception using message=code,errcode='P0001';end$$;
create function saas_provider_review_test.gate()returns void language plpgsql set search_path=pg_catalog as $$begin
 if current_setting('transaction_isolation')<>'read committed'then perform saas_provider_review_test.fail('TASK8_PROVIDER_REVIEW_ISOLATION_REQUIRED');end if;
 perform 1 from saas_provider_review_test.settings where singleton for share;
 perform 1 from saas_billing_test.settings where singleton for share;
 perform 1 from saas_control.runtime_config where singleton for share;
 if not exists(select from saas_provider_review_test.settings where singleton and enabled and mode='test'and not production_activation)
 then perform saas_provider_review_test.fail('TASK8_PROVIDER_REVIEW_DISABLED');end if;
 perform saas_billing_test.gate();
end$$;
create function saas_provider_review_test.context(p_session uuid,p_version bigint,p_tenant uuid,p_intent uuid)returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare i saas_billing_test.intents;b saas_billing_test.bindings;m saas_billing_test.plan_mappings;actor bigint;
begin
 perform saas_provider_review_test.gate();actor:=saas_control.authorize(p_session,p_version,'provider_test.mandate',p_tenant);
 select * into i from saas_billing_test.intents where id=p_intent and tenant_id=p_tenant and operation='initiate'and state='bound'for share;
 if not found then perform saas_provider_review_test.fail('TASK8_PROVIDER_REVIEW_INTENT_REQUIRED');end if;
 perform 1 from saas_control.tenant_lifecycle where tenant_id=p_tenant and property_id is not null and state not in('blocked','suspended','archived')for share;
 if not found then perform saas_provider_review_test.fail('TASK8_PROVIDER_REVIEW_LIFECYCLE_REQUIRED');end if;
 perform 1 from saas_control.subscriptions where tenant_id=p_tenant and contract_id=i.contract_id and cancelled_at is null and status not in('cancelled','suspended')for share;
 if not found then perform saas_provider_review_test.fail('TASK8_PROVIDER_REVIEW_CURRENT_CONTRACT_REQUIRED');end if;
 select * into b from saas_billing_test.bindings where id=i.binding_id and enabled and mode='test'and account_id=i.account_id for share;
 if not found then perform saas_provider_review_test.fail('TASK8_PROVIDER_REVIEW_BINDING_REQUIRED');end if;
 select * into m from saas_billing_test.plan_mappings where id=i.plan_mapping_id and binding_id=b.id;
 if not found or i.provider_subscription_id is null then perform saas_provider_review_test.fail('TASK8_PROVIDER_REVIEW_MAPPING_REQUIRED');end if;
 if exists(select from saas_billing_test.intents x where x.target_intent_id=i.id and x.operation='cancel'and x.state<>'rejected')
 then perform saas_provider_review_test.fail('TASK8_PROVIDER_REVIEW_CANCELLATION_PENDING');end if;
 return jsonb_build_object('tenantId',p_tenant,'intentId',i.id,'contractId',i.contract_id,'accountId',b.account_id,'credentialVersion',b.credential_version,
  'bindingId',b.id,'subscriptionId',i.provider_subscription_id,'providerPlanId',m.provider_plan_id,'totalCount',i.total_count,
  'totalMinor',(i.terms->>'totalMinor')::bigint,'interval',i.terms->>'interval','planName',i.terms->>'name','actorId',actor,
  'mode','test','productionActivationApproved',false);
end$$;
create function saas_provider_review_test.mandate_context(p_session uuid,p_version bigint,p_tenant uuid,p_intent uuid)returns jsonb
language sql security definer set search_path=pg_catalog as $$select saas_provider_review_test.context(p_session,p_version,p_tenant,p_intent)-'actorId'-'bindingId'$$;
create function saas_provider_review_test.record_mandate(p_session uuid,p_version bigint,p_tenant uuid,p_intent uuid,p_proof jsonb)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare c jsonb;r saas_provider_review_test.mandates;duplicate boolean:=false;
begin
 c:=saas_provider_review_test.context(p_session,p_version,p_tenant,p_intent);
 perform saas_billing_test.shape(p_proof,array['paymentId','subscriptionId','signatureDigest','verificationDigest']);
 if exists(select from unnest(array['paymentId','subscriptionId','signatureDigest','verificationDigest'])k where jsonb_typeof(p_proof->k)is distinct from'string')
 or p_proof->>'subscriptionId'is distinct from c->>'subscriptionId'or p_proof->>'paymentId'is null or p_proof->>'paymentId'!~'^pay_[A-Za-z0-9]{1,80}$'
 or p_proof->>'signatureDigest'is null or p_proof->>'signatureDigest'!~'^[a-f0-9]{64}$'
 or p_proof->>'verificationDigest'is null or p_proof->>'verificationDigest'!~'^[a-f0-9]{64}$'
 or p_proof->>'verificationDigest'is distinct from encode(sha256(convert_to(format('["%s","%s","%s","%s","%s"]',
  c->>'accountId',c->>'credentialVersion',p_proof->>'paymentId',c->>'subscriptionId',p_proof->>'signatureDigest'),'UTF8')),'hex')
 then perform saas_provider_review_test.fail('TASK8_PROVIDER_REVIEW_PROOF_INVALID');end if;
 perform pg_advisory_xact_lock(hashtextextended('task8-mandate:'||(c->>'bindingId')||':'||(p_proof->>'paymentId'),0));
 select * into r from saas_provider_review_test.mandates where binding_id=(c->>'bindingId')::uuid and payment_id=p_proof->>'paymentId';
 if found then
  if r.tenant_id<>p_tenant or r.intent_id<>p_intent or r.contract_id<>(c->>'contractId')::uuid
  or r.subscription_id<>c->>'subscriptionId'or r.signature_digest<>p_proof->>'signatureDigest'or r.verification_digest<>p_proof->>'verificationDigest'
  then perform saas_provider_review_test.fail('TASK8_PROVIDER_REVIEW_PROOF_CONFLICT');end if;duplicate:=true;
 else
  insert into saas_provider_review_test.mandates(tenant_id,intent_id,contract_id,binding_id,account_id,credential_version,subscription_id,payment_id,signature_digest,verification_digest,actor_id)
  values(p_tenant,p_intent,(c->>'contractId')::uuid,(c->>'bindingId')::uuid,c->>'accountId',c->>'credentialVersion',c->>'subscriptionId',p_proof->>'paymentId',p_proof->>'signatureDigest',p_proof->>'verificationDigest',(c->>'actorId')::bigint)returning * into r;
  insert into saas_provider_review_test.audit(tenant_id,intent_id,actor_id,receipt_id,action)values(p_tenant,p_intent,(c->>'actorId')::bigint,r.id,'mandate.signature_recorded');
 end if;
 return jsonb_build_object('receiptId',r.id,'tenantId',p_tenant,'intentId',p_intent,'duplicate',duplicate,'signatureVerified',true,
  'paymentCapturedVerified',false,'entitlementsChanged',false,'mode','test','productionActivationApproved',false);
end$$;
create function saas_provider_review_test.read_page(p_session uuid,p_version bigint,p_payload jsonb)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare tid uuid;k text;after_id uuid;n integer;items jsonb;more boolean;cursor_id uuid;
begin
 perform saas_provider_review_test.gate();perform saas_billing_test.shape(p_payload,array['tenantId','kind','afterId','limit']);
 tid:=(p_payload->>'tenantId')::uuid;k:=p_payload->>'kind';after_id:=(p_payload->>'afterId')::uuid;n:=(p_payload->>'limit')::integer;
 if tid is null or k is null or k not in('intents','holds','mappings','mandates')or n is null or n<1 or n>25 or jsonb_typeof(p_payload->'limit')<>'number'
 or p_payload->>'limit'!~'^[1-9][0-9]?$'or jsonb_typeof(p_payload->'tenantId')is distinct from'string'or jsonb_typeof(p_payload->'kind')is distinct from'string'
 or(p_payload->'afterId'<>'null'::jsonb and jsonb_typeof(p_payload->'afterId')is distinct from'string')
 then perform saas_provider_review_test.fail('TASK8_PROVIDER_REVIEW_INPUT_INVALID');end if;
 perform saas_control.authorize(p_session,p_version,'provider_test.review',tid);
 -- Pagination has a deterministic UUID cursor. A refresh restarts the scan;
 -- concurrent inserts are not represented as a fixed multi-request snapshot.
 if k='intents'then
  select coalesce(jsonb_agg(v.dto order by v.id)filter(where v.position<=n),'[]'::jsonb),coalesce(bool_or(v.position>n),false)into items,more
  from(select i.id,row_number()over(order by i.id)position,jsonb_build_object('id',i.id,'contractId',i.contract_id,'operation',i.operation,'state',i.state,
   'subscriptionId',i.provider_subscription_id,'totalCount',i.total_count,'createdAt',i.created_at)dto
   from saas_billing_test.intents i where i.tenant_id=tid and(after_id is null or i.id>after_id)order by i.id limit n+1)v;
 elsif k='holds'then
  select coalesce(jsonb_agg(v.dto order by v.id)filter(where v.position<=n),'[]'::jsonb),coalesce(bool_or(v.position>n),false)into items,more
  from(select h.id,row_number()over(order by h.id)position,jsonb_build_object('id',h.id,'intentId',e.intent_id,'reasonCode',h.reason_code,'createdAt',h.created_at)dto
   from saas_billing_projection_test.holds h join saas_billing_test.inbox e on e.id=h.event_id where h.tenant_id=tid and(after_id is null or h.id>after_id)order by h.id limit n+1)v;
 elsif k='mappings'then
  select coalesce(jsonb_agg(v.dto order by v.id)filter(where v.position<=n),'[]'::jsonb),coalesce(bool_or(v.position>n),false)into items,more
  from(select m.id,row_number()over(order by m.id)position,jsonb_build_object('id',m.id,'planVersionId',m.plan_version_id,'name',c.snapshot->>'name',
    'totalCount',m.total_count,'totalMinor',(c.snapshot->>'amountMinor')::bigint+round((c.snapshot->>'amountMinor')::numeric*(c.snapshot->>'taxBps')::numeric/10000),'interval',c.snapshot->>'interval')dto
   from saas_billing_test.plan_mappings m join saas_billing_test.bindings b on b.id=m.binding_id and b.enabled and b.mode='test'
   join saas_control.contracts c on c.tenant_id=tid and c.plan_version_id=m.plan_version_id join saas_control.subscriptions s on s.tenant_id=tid and s.contract_id=c.id
   where s.cancelled_at is null and s.status not in('cancelled','suspended')and(after_id is null or m.id>after_id)order by m.id limit n+1)v;
 else
  select coalesce(jsonb_agg(v.dto order by v.id)filter(where v.position<=n),'[]'::jsonb),coalesce(bool_or(v.position>n),false)into items,more
  from(select r.id,row_number()over(order by r.id)position,jsonb_build_object('id',r.id,'intentId',r.intent_id,'createdAt',r.created_at)dto
   from saas_provider_review_test.mandates r where r.tenant_id=tid and(after_id is null or r.id>after_id)order by r.id limit n+1)v;
 end if;
 if more then cursor_id:=(items->(jsonb_array_length(items)-1)->>'id')::uuid;end if;
 return jsonb_build_object('tenantId',tid,'kind',k,'items',items,'nextCursor',cursor_id,'mode','test','productionActivationApproved',false);
end$$;
-- Server composition retains this lifecycle lock through canonical execute.
create function saas_provider_review_test.assert_contract_change(p_session uuid,p_version bigint,p_operation text,p_tenant uuid)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$declare current_contract uuid;begin
 perform saas_provider_review_test.gate();
 if p_operation is null or p_operation not in('subscriptions.assign','subscriptions.change','subscriptions.cancel')or p_tenant is null
 then perform saas_provider_review_test.fail('TASK8_PROVIDER_REVIEW_INPUT_INVALID');end if;
 perform saas_control.authorize(p_session,p_version,p_operation,p_tenant);
 perform 1 from saas_control.tenant_lifecycle where tenant_id=p_tenant for update;
 if not found then perform saas_provider_review_test.fail('TASK8_PROVIDER_REVIEW_LIFECYCLE_REQUIRED');end if;
 select contract_id into current_contract from saas_control.subscriptions where tenant_id=p_tenant;
 if exists(select from saas_billing_test.intents where tenant_id=p_tenant and contract_id=current_contract and state<>'rejected')
 then perform saas_provider_review_test.fail('TASK8_PROVIDER_CONTRACT_CHANGE_REQUIRES_PROVIDER_WORKFLOW');end if;
 return jsonb_build_object('allowed',true,'providerMutationPerformed',false,'mode','test');
end$$;
create function saas_provider_review_test.immutable()returns trigger language plpgsql set search_path=pg_catalog as $$begin
 perform saas_provider_review_test.fail('TASK8_PROVIDER_REVIEW_IMMUTABLE');return null;end$$;
create trigger immutable_mandates before update or delete on saas_provider_review_test.mandates for each row execute function saas_provider_review_test.immutable();
create trigger immutable_audit before update or delete on saas_provider_review_test.audit for each row execute function saas_provider_review_test.immutable();
do $acl$declare r record;g record;begin
 for g in select distinct coalesce(x.rolname,'PUBLIC')grantee from pg_namespace n cross join lateral aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner)))a
 left join pg_roles x on x.oid=a.grantee where n.nspname='saas_provider_review_test'and a.grantee<>n.nspowner and a.grantee<>(select oid from pg_roles where rolname='saas_control_owner')loop
 execute format('revoke all on schema saas_provider_review_test from %s restrict',case when g.grantee='PUBLIC'then'public'else quote_ident(g.grantee)end);end loop;
 for r in select c.relname,c.oid from pg_class c where c.relnamespace='saas_provider_review_test'::regnamespace and c.relkind='r'loop
  for g in select distinct coalesce(x.rolname,'PUBLIC')grantee from pg_class c cross join lateral aclexplode(coalesce(c.relacl,acldefault('r',c.relowner)))a
   left join pg_roles x on x.oid=a.grantee where c.oid=r.oid and a.grantee<>c.relowner loop
   execute format('revoke all on table saas_provider_review_test.%I from %s restrict',r.relname,case when g.grantee='PUBLIC'then'public'else quote_ident(g.grantee)end);end loop;
  execute format('alter table saas_provider_review_test.%I enable row level security',r.relname);
  execute format('alter table saas_provider_review_test.%I force row level security',r.relname);
  execute format('create policy private_owner on saas_provider_review_test.%I to saas_control_owner using(true)with check(true)',r.relname);
  execute format('alter table saas_provider_review_test.%I owner to saas_control_owner',r.relname);
 end loop;
 for r in select p.oid,p.proname,pg_get_function_identity_arguments(p.oid)args from pg_proc p where p.pronamespace='saas_provider_review_test'::regnamespace loop
  for g in select distinct coalesce(x.rolname,'PUBLIC')grantee from pg_proc p cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner)))a
   left join pg_roles x on x.oid=a.grantee where p.oid=r.oid and a.grantee<>p.proowner loop
   execute format('revoke all on function saas_provider_review_test.%I(%s)from %s restrict',r.proname,r.args,case when g.grantee='PUBLIC'then'public'else quote_ident(g.grantee)end);end loop;
  execute format('alter function saas_provider_review_test.%I(%s)owner to saas_control_owner',r.proname,r.args);
 end loop;
end $acl$;
grant usage on schema saas_provider_review_test to app_tenant_runtime;
set local role saas_control_owner;
grant execute on function saas_provider_review_test.read_page(uuid,bigint,jsonb),saas_provider_review_test.mandate_context(uuid,bigint,uuid,uuid),
 saas_provider_review_test.record_mandate(uuid,bigint,uuid,uuid,jsonb),saas_provider_review_test.assert_contract_change(uuid,bigint,text,uuid)to app_tenant_runtime;
reset role;
revoke create on schema saas_provider_review_test from saas_control_owner;
commit;
