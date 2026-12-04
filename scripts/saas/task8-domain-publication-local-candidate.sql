-- LOCAL SYNTHETIC CANDIDATE ONLY. Not a target migration or activation approval.
-- Reviewed parent delta: literal-host unique index, two UPDATE column grants,
-- one request-bound UPDATE policy. No accepted SQL replacement or external FK.
begin;
set local lock_timeout='2s';
set local statement_timeout='30s';
set local search_path=pg_catalog;
do $guard$begin
 if current_database()!~'^task8_disposable_provider_[0-9]{13}_[0-9a-f]{8}$'
 or current_setting('app.task8_disposable',true)is distinct from'task8_synthetic_only'
 or current_setting('port')<>'55458'or current_setting('listen_addresses')<>'127.0.0.1'
 or current_user<>'postgres'or not exists(select from pg_roles where rolname=current_user and rolsuper)
 or to_regnamespace('saas_domain_publication_test')is not null
 or to_regprocedure('saas_domains_test.gate(boolean)')is null
 or not exists(select from pg_roles where rolname='saas_control_owner'and not rolcanlogin and not rolinherit
  and not rolsuper and not rolbypassrls and not rolcreatedb and not rolcreaterole and not rolreplication)
 then raise exception 'TASK8_DOMAIN_PUBLICATION_LOCAL_SYNTHETIC_DATABASE_REQUIRED';end if;
 if exists(select from public.hotels where primary_domain is not null and not saas_domains_test.strict_host(primary_domain))
 or exists(select from public.hotels where primary_domain is not null group by lower(primary_domain)having count(*)>1)
 then raise exception 'TASK8_DOMAIN_PUBLICATION_CANONICAL_HOST_PREFLIGHT_REQUIRED';end if;
end$guard$;
create schema saas_domain_publication_test;
revoke all on schema saas_domain_publication_test from public,anon,authenticated,service_role,app_tenant_runtime;
grant usage,create on schema saas_domain_publication_test to saas_control_owner;
create unique index task8_domain_publication_host_uidx on public.hotels(lower(primary_domain))where primary_domain is not null and primary_domain<>'';
create table saas_domain_publication_test.settings(
 singleton boolean primary key default true check(singleton),enabled boolean not null default false,
 allow_test_activation boolean not null default false,mode text not null default 'test'check(mode='test'),
 environment text not null default 'isolated_staging'check(environment='isolated_staging'),
 production_activation boolean not null default false check(not production_activation)
);
insert into saas_domain_publication_test.settings(singleton)values(true);
create table saas_domain_publication_test.proofs(
 token_digest text primary key check(token_digest~'^[a-f0-9]{64}$'),session_id uuid not null,session_version bigint not null check(session_version>0),
 actor_id bigint not null,operation text not null check(operation in('preview.publish','test.activate','deactivate')),
 payload_digest text not null check(payload_digest~'^[a-f0-9]{64}$'),expires_at timestamptz not null,consumed_at timestamptz
);
create table saas_domain_publication_test.requests(
 id uuid primary key default gen_random_uuid(),actor_id bigint not null,session_id uuid not null,session_version bigint not null check(session_version>0),
 tenant_id uuid not null,property_id bigint not null,property_slug text not null,domain_id uuid not null,
 operation text not null check(operation in('preview.publish','test.activate','deactivate')),
 idempotency_key text not null check(idempotency_key~'^[A-Za-z0-9._:-]{8,120}$'),payload_digest text not null check(payload_digest~'^[a-f0-9]{64}$'),
 expected_effect_version bigint not null check(expected_effect_version>=0),hostname text not null check(saas_domains_test.strict_host(hostname)),
 domain_revision integer not null check(domain_revision>=0),job_id uuid,configuration_revision integer,
 expected_ingress text,manifest_sha256 text,observation_id uuid,observation_digest text,
 canonical_before jsonb not null,canonical_before_digest text not null check(canonical_before_digest~'^[a-f0-9]{64}$'),
 canonical_after_digest text not null check(canonical_after_digest~'^[a-f0-9]{64}$'),source_digest text not null check(source_digest~'^[a-f0-9]{64}$'),
 desired_active boolean not null,reason text not null check(length(btrim(reason))between 8 and 500),
 expires_at timestamptz not null,created_at timestamptz not null default clock_timestamp(),
 state text not null default 'prepared'check(state in('prepared','applied')),
 applied_effect_version bigint,applied_at timestamptz,unique(actor_id,idempotency_key),
 check(desired_active=(operation='test.activate')),
 check((state='prepared'and applied_effect_version is null and applied_at is null)or(state='applied'and applied_effect_version=expected_effect_version+1 and applied_at is not null))
);
create table saas_domain_publication_test.effects(
 property_id bigint primary key,tenant_id uuid not null,domain_id uuid not null,hostname text not null check(saas_domains_test.strict_host(hostname)),
 version bigint not null check(version>0),request_id uuid not null,canonical_digest text not null check(canonical_digest~'^[a-f0-9]{64}$'),
 mapped boolean not null,active boolean not null,updated_at timestamptz not null default clock_timestamp(),check(not active or mapped)
);
create unique index publication_owned_host on saas_domain_publication_test.effects(hostname)where mapped;
-- Approvals are operator-created immutable artifacts, not a browser assertion.
-- No runtime insert privilege and no approval-minting RPC are issued.
create table saas_domain_publication_test.approvals(
 id uuid primary key default gen_random_uuid(),request_id uuid not null unique,tenant_id uuid not null,property_id bigint not null,domain_id uuid not null,
 job_id uuid not null,domain_revision integer not null,configuration_revision integer not null,manifest_sha256 text not null check(manifest_sha256~'^[a-f0-9]{64}$'),
 source_digest text not null check(source_digest~'^[a-f0-9]{64}$'),expected_effect_version bigint not null check(expected_effect_version>=0),
 canonical_before_digest text not null check(canonical_before_digest~'^[a-f0-9]{64}$'),
 gate_receipts jsonb not null check(jsonb_typeof(gate_receipts)='object'),property_route_receipt jsonb not null check(jsonb_typeof(property_route_receipt)='object'),
 evidence_scope text not null check(evidence_scope in('isolated_test_observed','synthetic_disposable')),
 operator_reference text not null check(length(btrim(operator_reference))between 8 and 200),
 approved_at timestamptz not null default clock_timestamp(),expires_at timestamptz not null check(expires_at>approved_at),
 mode text not null default 'test'check(mode='test'),production_activation boolean not null default false check(not production_activation)
);
create table saas_domain_publication_test.audit(
 id uuid primary key default gen_random_uuid(),request_id uuid not null,tenant_id uuid not null,property_id bigint not null,actor_id bigint not null,
 action text not null check(action in('request.prepared','preview.published','test.activated','mapping.deactivated')),
 effect_version bigint not null check(effect_version>=0),created_at timestamptz not null default clock_timestamp()
);
create function saas_domain_publication_test.fail(p_code text)returns void language plpgsql set search_path=pg_catalog as $$begin raise exception '%',p_code;end$$;
create function saas_domain_publication_test.gate()returns void language plpgsql set search_path=pg_catalog as $$begin
 perform 1 from saas_control.runtime_config where singleton for share;
 perform 1 from saas_domain_publication_test.settings where singleton for share;
 if not exists(select from saas_control.runtime_config where singleton and enabled and provider_mode='mock_test'and not production_activation)
 or not exists(select from saas_domain_publication_test.settings where singleton and enabled and mode='test'and environment='isolated_staging'and not production_activation)
 then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_DISABLED');end if;
end$$;
create function saas_domain_publication_test.payload(p_operation text,p_payload jsonb)returns void language plpgsql set search_path=pg_catalog as $$begin
 if p_operation is null or p_operation not in('preview.publish','test.activate','deactivate')then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_OPERATION_INVALID');end if;
 perform saas_control.shape(p_payload,array['tenantId','domainId','expectedEffectVersion','reason']);
 if exists(select from unnest(array['tenantId','domainId'])k where jsonb_typeof(p_payload->k)is distinct from'string'or p_payload->>k!~'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')
 or jsonb_typeof(p_payload->'expectedEffectVersion')is distinct from'number'or p_payload->>'expectedEffectVersion'!~'^(0|[1-9][0-9]{0,14})$'
 or (p_payload->>'expectedEffectVersion')::numeric>9007199254740990
 or jsonb_typeof(p_payload->'reason')is distinct from'string'or length(btrim(p_payload->>'reason'))not between 8 and 500
 then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_INPUT_INVALID');end if;
end$$;
create function saas_domain_publication_test.canonical(p_property bigint)returns jsonb language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('propertyId',id::text,'tenantId',tenant_id,'slug',slug,'primaryDomain',primary_domain,'subdomain',subdomain,'active',is_active)from public.hotels where id=p_property
$$;
create function saas_domain_publication_test.issue_stepup(p_session uuid,p_version bigint,p_operation text,p_payload jsonb)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$declare v_actor bigint;v_token text;v_until timestamptz;begin
 perform saas_domain_publication_test.gate();perform saas_domain_publication_test.payload(p_operation,p_payload);
 v_actor:=saas_control.authorize(p_session,p_version,'domains.publication.'||p_operation,(p_payload->>'tenantId')::uuid);
 v_token:=encode(sha256(convert_to(gen_random_uuid()::text||gen_random_uuid()::text,'UTF8')),'hex');v_until:=clock_timestamp()+interval'5 minutes';
 insert into saas_domain_publication_test.proofs(token_digest,session_id,session_version,actor_id,operation,payload_digest,expires_at)
 values(encode(sha256(convert_to(v_token,'UTF8')),'hex'),p_session,p_version,v_actor,p_operation,saas_control.digest(p_payload),v_until);
 return jsonb_build_object('token',v_token,'expiresAt',v_until);
end$$;
create function saas_domain_publication_test.current_observation(p_domain uuid,p_tenant uuid,p_property bigint)returns jsonb
language plpgsql set search_path=pg_catalog as $$declare v_j saas_domains_test.jobs;v_e saas_domains_test.evidence;begin
 perform saas_domains_test.gate(true);
 perform 1 from saas_control.domains where id=p_domain for share;
 perform 1 from saas_control.tenant_lifecycle where tenant_id=p_tenant for share;
 select j.*into v_j from saas_domains_test.domain_revisions r join saas_domains_test.jobs j on j.id=r.current_job_id
 where r.domain_id=p_domain and r.current_revision=j.revision for share of r,j;
 if not found or v_j.tenant_id<>p_tenant or v_j.property_id<>p_property or v_j.state<>'verified'or v_j.expires_at<=clock_timestamp()
 then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_FRESH_OBSERVATION_REQUIRED');end if;
 perform saas_domains_test.assert_current(v_j);
 select *into v_e from saas_domains_test.evidence where job_id=v_j.id for share;
 if not found or v_e.state<>'verified'or not(v_e.ownership_verified and v_e.public_addresses_verified and v_e.ingress_verified and v_e.tls_ready and v_e.frontend_build_verified)
 or v_e.observed_at>clock_timestamp()or v_e.valid_until<=clock_timestamp()or v_e.property_routing_verified or v_e.public_activation_approved
 then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_FRESH_OBSERVATION_REQUIRED');end if;
 return jsonb_build_object('hostname',v_j.hostname,'jobId',v_j.id,'revision',v_j.revision,'configurationRevision',v_j.configuration_revision,
  'expectedIngress',v_j.expected_ingress,'manifestSha256',v_j.expected_manifest_sha256,'observationId',v_e.id,'observationDigest',v_e.observation_digest,'validUntil',v_e.valid_until);
end$$;
create function saas_domain_publication_test.receipt(p_request uuid,p_duplicate boolean)returns jsonb language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('requestId',r.id,'tenantId',r.tenant_id,'domainId',r.domain_id,'operation',r.operation,
  'state',case when r.state='prepared'and r.expires_at<=clock_timestamp()then'expired'else r.state end,'propertyId',r.property_id::text,'propertySlug',r.property_slug,'hostname',r.hostname,
  'effectVersion',coalesce(r.applied_effect_version,r.expected_effect_version),'domainRevision',r.domain_revision,'sourceDigest',r.source_digest,'expiresAt',r.expires_at,
  'effectCurrent',coalesce(r.state='applied'and e.request_id=r.id and e.version=r.applied_effect_version and saas_control.digest(saas_domain_publication_test.canonical(r.property_id))=e.canonical_digest,false),
  'canonicalActive',coalesce(h.is_active,false),'testPublicationApproved',coalesce(r.operation='test.activate'and r.state='applied'and e.request_id=r.id and e.active and h.is_active
   and e.version=r.applied_effect_version and saas_control.digest(saas_domain_publication_test.canonical(r.property_id))=e.canonical_digest,false),
  'mode','test','productionActivationApproved',false,'duplicate',p_duplicate)
 from saas_domain_publication_test.requests r left join saas_domain_publication_test.effects e on e.property_id=r.property_id and e.tenant_id=r.tenant_id
 left join public.hotels h on h.id=r.property_id and h.tenant_id=r.tenant_id where r.id=p_request
$$;
create function saas_domain_publication_test.prepare(p_session uuid,p_version bigint,p_operation text,p_payload jsonb,p_key text,p_proof text)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_actor bigint;v_d saas_control.domains;v_e saas_domain_publication_test.effects;v_r saas_domain_publication_test.requests;
 v_before jsonb;v_after jsonb;v_observation jsonb;v_now timestamptz;v_until timestamptz;v_host text;v_version bigint;v_source text;
begin
 perform saas_domain_publication_test.gate();perform saas_domain_publication_test.payload(p_operation,p_payload);
 v_actor:=saas_control.authorize(p_session,p_version,'domains.publication.'||p_operation,(p_payload->>'tenantId')::uuid);
 if p_key is null or p_key!~'^[A-Za-z0-9._:-]{8,120}$'then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_INPUT_INVALID');end if;
 perform pg_advisory_xact_lock(hashtextextended('task8-domain-publication:'||v_actor::text||':'||p_key,0));
 select *into v_r from saas_domain_publication_test.requests where actor_id=v_actor and idempotency_key=p_key for update;
 if found then
  if v_r.payload_digest<>saas_control.digest(p_payload)or v_r.operation<>p_operation or v_r.session_id<>p_session or v_r.session_version<>p_version
  then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_IDEMPOTENCY_CONFLICT');end if;
  return saas_domain_publication_test.receipt(v_r.id,true);
 end if;
 -- Serializes every addon writer. The canonical unique index also constrains
 -- legacy writers that do not use this advisory lock.
 perform pg_advisory_xact_lock(hashtextextended('task8-domain-publication:canonical',0));
 select *into v_d from saas_control.domains where id=(p_payload->>'domainId')::uuid and tenant_id=(p_payload->>'tenantId')::uuid for share;
 if not found then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_DOMAIN_REQUIRED');end if;
 perform 1 from public.hotels where id=v_d.property_id and tenant_id=v_d.tenant_id for update;
 if not found then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_CANONICAL_SCOPE_REQUIRED');end if;
 v_before:=saas_domain_publication_test.canonical(v_d.property_id);
 select *into v_e from saas_domain_publication_test.effects where property_id=v_d.property_id for update;
 v_version:=coalesce(v_e.version,0);
 if v_version<>(p_payload->>'expectedEffectVersion')::bigint or(v_e.property_id is not null and v_e.tenant_id<>v_d.tenant_id)
 then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_STALE');end if;
 v_now:=clock_timestamp();v_until:=v_now+interval'5 minutes';v_host:=v_d.hostname;
 if p_operation='deactivate'then
  if v_e.property_id is null or not v_e.mapped or v_e.domain_id<>v_d.id or v_e.hostname is distinct from v_before->>'primaryDomain'
   or v_e.canonical_digest<>saas_control.digest(v_before)
  then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_OWNED_MAPPING_REQUIRED');end if;
 else
  v_observation:=saas_domain_publication_test.current_observation(v_d.id,v_d.tenant_id,v_d.property_id);
  v_until:=least(v_until,(v_observation->>'validUntil')::timestamptz);
  if(v_before->>'active')::boolean or(v_before->>'primaryDomain'is not null and v_before->>'primaryDomain'<>v_host)
  then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_INACTIVE_PREVIEW_REQUIRED');end if;
  if p_operation='test.activate'and(v_e.property_id is null or not v_e.mapped or v_e.active or v_e.domain_id<>v_d.id
   or v_e.hostname<>v_host or v_e.canonical_digest<>saas_control.digest(v_before))
  then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_OWNED_PREVIEW_REQUIRED');end if;
 end if;
 if exists(select from public.hotels where id<>v_d.property_id and lower(primary_domain)=v_host)
 then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_HOST_CONFLICT');end if;
 v_after:=v_before||jsonb_build_object('primaryDomain',case when p_operation='deactivate'then null else v_host end,'active',p_operation='test.activate');
 v_source:=saas_control.digest(jsonb_build_object('operation',p_operation,'canonical',v_before,'observation',v_observation,'effectVersion',v_version,'domainId',v_d.id,'hostname',v_host));
 update saas_domain_publication_test.proofs set consumed_at=v_now where token_digest=encode(sha256(convert_to(coalesce(p_proof,''),'UTF8')),'hex')
 and session_id=p_session and session_version=p_version and actor_id=v_actor and operation=p_operation and payload_digest=saas_control.digest(p_payload)
 and consumed_at is null and expires_at>v_now;
 if not found then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_STEPUP_INVALID');end if;
 insert into saas_domain_publication_test.requests(actor_id,session_id,session_version,tenant_id,property_id,property_slug,domain_id,operation,idempotency_key,payload_digest,
  expected_effect_version,hostname,domain_revision,job_id,configuration_revision,expected_ingress,manifest_sha256,observation_id,observation_digest,
  canonical_before,canonical_before_digest,canonical_after_digest,source_digest,desired_active,reason,expires_at)
 values(v_actor,p_session,p_version,v_d.tenant_id,v_d.property_id,v_before->>'slug',v_d.id,p_operation,p_key,saas_control.digest(p_payload),v_version,v_host,
  coalesce((v_observation->>'revision')::integer,0),(v_observation->>'jobId')::uuid,(v_observation->>'configurationRevision')::integer,
  v_observation->>'expectedIngress',v_observation->>'manifestSha256',(v_observation->>'observationId')::uuid,v_observation->>'observationDigest',
  v_before,saas_control.digest(v_before),saas_control.digest(v_after),v_source,p_operation='test.activate',p_payload->>'reason',v_until)returning *into v_r;
 insert into saas_domain_publication_test.audit(request_id,tenant_id,property_id,actor_id,action,effect_version)values(v_r.id,v_r.tenant_id,v_r.property_id,v_actor,'request.prepared',v_version);
 return saas_domain_publication_test.receipt(v_r.id,false);
end$$;
create function saas_domain_publication_test.approval_required(p_r saas_domain_publication_test.requests)returns void language plpgsql set search_path=pg_catalog as $$
declare v_a saas_domain_publication_test.approvals;v_gate text;v_record jsonb;v_route jsonb;v_now timestamptz:=clock_timestamp();v_artifacts text[]:=array[]::text[];begin
 if not exists(select from saas_domain_publication_test.settings where singleton and allow_test_activation and environment='isolated_staging')
 then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_TEST_ACTIVATION_DISABLED');end if;
 if not exists(select from saas_control.tenant_lifecycle where tenant_id=p_r.tenant_id and property_id=p_r.property_id and state='approved_for_test')
 or not exists(select from public.tenants where id=p_r.tenant_id and status='active')
 or not exists(select from public.hotel_staff_access where tenant_id=p_r.tenant_id and property_id=p_r.property_id and role='owner'and is_active)
 then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_LIVE_GATES_REQUIRED');end if;
 select *into v_a from saas_domain_publication_test.approvals where request_id=p_r.id for share;
 if not found or v_a.tenant_id<>p_r.tenant_id or v_a.property_id<>p_r.property_id or v_a.domain_id<>p_r.domain_id or v_a.job_id<>p_r.job_id
 or v_a.domain_revision<>p_r.domain_revision or v_a.configuration_revision<>p_r.configuration_revision or v_a.manifest_sha256<>p_r.manifest_sha256
 or v_a.source_digest<>p_r.source_digest or v_a.expected_effect_version<>p_r.expected_effect_version or v_a.canonical_before_digest<>p_r.canonical_before_digest
 or v_a.approved_at>v_now or v_a.expires_at<=v_now or v_a.expires_at>p_r.expires_at
 or(v_a.evidence_scope='synthetic_disposable'and(current_database()!~'^task8_disposable_provider_[0-9]{13}_[0-9a-f]{8}$'or current_setting('app.task8_disposable',true)is distinct from'task8_synthetic_only'))
 then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_INDEPENDENT_APPROVAL_REQUIRED');end if;
 perform saas_control.shape(v_a.gate_receipts,array['task1','task5','task7','storage','payment','owner','configuration','canonical']);
 foreach v_gate in array array['task1','task5','task7','storage','payment','owner','configuration','canonical']loop
  v_record:=v_a.gate_receipts->v_gate;
  perform saas_control.shape(v_record,array['check','result','sourceDigest','artifactSha256','capturedAt','validUntil']);
  if v_record->>'check'is distinct from(case v_gate when'task1'then'TASK1_ISOLATION_VERIFIED'when'task5'then'TASK5_ENTITLEMENTS_VERIFIED'
   when'task7'then'TASK7_SECURITY_READINESS_VERIFIED'when'storage'then'STORAGE_ISOLATION_VERIFIED'when'payment'then'PAYMENT_TEST_ACCEPTANCE_VERIFIED'
   when'owner'then'OWNER_ACCESS_VERIFIED'when'configuration'then'CONFIGURATION_TEST_VERIFIED'else'CANONICAL_MAPPING_SNAPSHOT_VERIFIED'end)
   or v_record->>'result'is distinct from'PASS'or v_record->>'sourceDigest'is distinct from p_r.source_digest
   or coalesce(v_record->>'artifactSha256','')!~'^[a-f0-9]{64}$'
   or(v_record->>'artifactSha256')=any(v_artifacts)
   or jsonb_typeof(v_record->'capturedAt')is distinct from'string'or jsonb_typeof(v_record->'validUntil')is distinct from'string'
   or(v_record->>'capturedAt')::timestamptz>v_now or(v_record->>'capturedAt')::timestamptz<v_now-interval'24 hours'
   or(v_record->>'validUntil')::timestamptz<=v_now
  then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_GATE_EVIDENCE_REQUIRED');end if;
  v_artifacts:=array_append(v_artifacts,v_record->>'artifactSha256');
 end loop;
 v_route:=v_a.property_route_receipt;
 perform saas_control.shape(v_route,array['check','httpStatus','tenantId','propertyId','domainId','hostname','manifestSha256','sourceDigest','artifactSha256','observedAt','validUntil']);
 if v_route->>'check'is distinct from'CANONICAL_PROPERTY_ROUTE_VERIFIED'or jsonb_typeof(v_route->'httpStatus')is distinct from'number'or v_route->>'httpStatus'is distinct from'200'
 or v_route->>'tenantId'is distinct from p_r.tenant_id::text or v_route->>'propertyId'is distinct from p_r.property_id::text
 or v_route->>'domainId'is distinct from p_r.domain_id::text or v_route->>'hostname'is distinct from p_r.hostname
 or v_route->>'manifestSha256'is distinct from p_r.manifest_sha256 or v_route->>'sourceDigest'is distinct from p_r.source_digest
 or coalesce(v_route->>'artifactSha256','')!~'^[a-f0-9]{64}$'or(v_route->>'artifactSha256')=any(v_artifacts)
 or jsonb_typeof(v_route->'observedAt')is distinct from'string'or jsonb_typeof(v_route->'validUntil')is distinct from'string'
 or(v_route->>'observedAt')::timestamptz>v_now
 or(v_route->>'observedAt')::timestamptz<v_now-interval'5 minutes'or(v_route->>'validUntil')::timestamptz<=v_now
 or(v_route->>'validUntil')::timestamptz>p_r.expires_at
 then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_PROPERTY_ROUTE_EVIDENCE_REQUIRED');end if;
end$$;
create function saas_domain_publication_test.write_allowed(p_property bigint,p_tenant uuid,p_slug text,p_primary text,p_subdomain text,p_active boolean)returns boolean
language sql stable set search_path=pg_catalog as $$
 select exists(select from saas_domain_publication_test.requests r where r.id=nullif(current_setting('saas_publication.request_id',true),'')::uuid
  and r.state='prepared'and r.property_id=p_property and r.tenant_id=p_tenant and r.property_slug=p_slug
  and r.session_id=nullif(current_setting('saas.session_id',true),'')::uuid
  and saas_control.digest(jsonb_build_object('propertyId',p_property::text,'tenantId',p_tenant,'slug',p_slug,'primaryDomain',p_primary,'subdomain',p_subdomain,'active',p_active))
   in(r.canonical_before_digest,r.canonical_after_digest))
$$;
create policy task8_domain_publication_update on public.hotels for update to saas_control_owner
 using(saas_domain_publication_test.write_allowed(id,tenant_id,slug,primary_domain,subdomain,is_active))
 with check(saas_domain_publication_test.write_allowed(id,tenant_id,slug,primary_domain,subdomain,is_active));
grant update(primary_domain,is_active)on public.hotels to saas_control_owner;
create function saas_domain_publication_test.apply(p_session uuid,p_version bigint,p_tenant uuid,p_request uuid)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_r saas_domain_publication_test.requests;v_e saas_domain_publication_test.effects;v_actor bigint;v_observation jsonb;v_before jsonb;v_count integer;v_version bigint;begin
 perform saas_domain_publication_test.gate();
 v_actor:=saas_control.authorize(p_session,p_version,'domains.publication.apply',p_tenant);
 perform pg_advisory_xact_lock(hashtextextended('task8-domain-publication:canonical',0));
 select *into v_r from saas_domain_publication_test.requests where id=p_request and tenant_id=p_tenant for update;
 if not found then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_REQUEST_REQUIRED');end if;
 perform saas_control.authorize(p_session,p_version,'domains.publication.'||v_r.operation,p_tenant);
 if v_r.actor_id<>v_actor or v_r.session_id<>p_session or v_r.session_version<>p_version
 then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_SESSION_BINDING_REQUIRED');end if;
 if v_r.state='applied'then return saas_domain_publication_test.receipt(v_r.id,true);end if;
 if v_r.expires_at<=clock_timestamp()then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_EXPIRED');end if;
 perform 1 from public.hotels where id=v_r.property_id and tenant_id=v_r.tenant_id for update;
 v_before:=saas_domain_publication_test.canonical(v_r.property_id);
 select *into v_e from saas_domain_publication_test.effects where property_id=v_r.property_id for update;
 if v_before is null or saas_control.digest(v_before)<>v_r.canonical_before_digest or coalesce(v_e.version,0)<>v_r.expected_effect_version
 or(v_e.property_id is not null and v_e.tenant_id<>v_r.tenant_id)
 then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_STALE');end if;
 if v_r.operation<>'deactivate'then
  v_observation:=saas_domain_publication_test.current_observation(v_r.domain_id,v_r.tenant_id,v_r.property_id);
  if v_observation->>'jobId'is distinct from v_r.job_id::text or(v_observation->>'revision')::integer<>v_r.domain_revision
  or(v_observation->>'configurationRevision')::integer<>v_r.configuration_revision or v_observation->>'expectedIngress'is distinct from v_r.expected_ingress
  or v_observation->>'manifestSha256'is distinct from v_r.manifest_sha256 or v_observation->>'observationId'is distinct from v_r.observation_id::text
  or v_observation->>'observationDigest'is distinct from v_r.observation_digest
  then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_STALE');end if;
 else
  if v_e.property_id is null or not v_e.mapped or v_e.domain_id<>v_r.domain_id or v_e.hostname<>v_r.hostname or v_e.canonical_digest<>v_r.canonical_before_digest
  then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_OWNED_MAPPING_REQUIRED');end if;
 end if;
 if v_r.operation='test.activate'then perform saas_domain_publication_test.approval_required(v_r);end if;
 if v_r.operation<>'deactivate'and exists(select from public.hotels where id<>v_r.property_id and lower(primary_domain)=v_r.hostname)
 then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_HOST_CONFLICT');end if;
 perform set_config('saas_publication.request_id',v_r.id::text,true);
 update public.hotels set primary_domain=case when v_r.operation='deactivate'then null else v_r.hostname end,is_active=v_r.desired_active
 where id=v_r.property_id and tenant_id=v_r.tenant_id;
 get diagnostics v_count=row_count;
 if v_count<>1 or saas_control.digest(saas_domain_publication_test.canonical(v_r.property_id))<>v_r.canonical_after_digest
 then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_CANONICAL_WRITE_UNCONFIRMED');end if;
 v_version:=v_r.expected_effect_version+1;
 insert into saas_domain_publication_test.effects(property_id,tenant_id,domain_id,hostname,version,request_id,canonical_digest,mapped,active)
 values(v_r.property_id,v_r.tenant_id,v_r.domain_id,v_r.hostname,v_version,v_r.id,v_r.canonical_after_digest,v_r.operation<>'deactivate',v_r.desired_active)
 on conflict(property_id)do update set tenant_id=excluded.tenant_id,domain_id=excluded.domain_id,hostname=excluded.hostname,version=excluded.version,
 request_id=excluded.request_id,canonical_digest=excluded.canonical_digest,mapped=excluded.mapped,active=excluded.active,updated_at=clock_timestamp();
 update saas_domain_publication_test.requests set state='applied',applied_effect_version=v_version,applied_at=clock_timestamp()where id=v_r.id;
 insert into saas_domain_publication_test.audit(request_id,tenant_id,property_id,actor_id,action,effect_version)
 values(v_r.id,v_r.tenant_id,v_r.property_id,v_actor,case v_r.operation when'preview.publish'then'preview.published'when'test.activate'then'test.activated'else'mapping.deactivated'end,v_version);
 return saas_domain_publication_test.receipt(v_r.id,false);
end$$;
create function saas_domain_publication_test.read_request(p_session uuid,p_version bigint,p_tenant uuid,p_request uuid)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$begin
 perform saas_domain_publication_test.gate();perform saas_control.authorize(p_session,p_version,'domains.publication.read',p_tenant);
 if not exists(select from saas_domain_publication_test.requests where id=p_request and tenant_id=p_tenant)then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_REQUEST_REQUIRED');end if;
 return saas_domain_publication_test.receipt(p_request,false);
end$$;
create function saas_domain_publication_test.scope_revision(p_tenant uuid,p_property bigint)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$declare v_version bigint;begin
 if current_setting('app.tenant_id',true)is distinct from p_tenant::text or current_setting('app.property_id',true)is distinct from p_property::text
 then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_CANONICAL_SCOPE_REQUIRED');end if;
 if not exists(select from public.hotels where id=p_property and tenant_id=p_tenant)then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_CANONICAL_SCOPE_REQUIRED');end if;
 select version into v_version from saas_domain_publication_test.effects where property_id=p_property and tenant_id=p_tenant;
 return jsonb_build_object('effectVersion',coalesce(v_version,0),'mode','test','productionActivationApproved',false);
end$$;
create function saas_domain_publication_test.immutable()returns trigger language plpgsql set search_path=pg_catalog as $$begin perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_IMMUTABLE');return null;end$$;
create function saas_domain_publication_test.request_guard()returns trigger language plpgsql set search_path=pg_catalog as $$begin
 if tg_op='DELETE'or(to_jsonb(new)-array['state','applied_effect_version','applied_at'])is distinct from(to_jsonb(old)-array['state','applied_effect_version','applied_at'])or old.state<>'prepared'or new.state<>'applied'
 then perform saas_domain_publication_test.fail('TASK8_DOMAIN_PUBLICATION_IMMUTABLE');end if;return new;
end$$;
create trigger publication_approval_immutable before update or delete on saas_domain_publication_test.approvals for each row execute function saas_domain_publication_test.immutable();
create trigger publication_audit_immutable before update or delete on saas_domain_publication_test.audit for each row execute function saas_domain_publication_test.immutable();
create trigger publication_request_guard before update or delete on saas_domain_publication_test.requests for each row execute function saas_domain_publication_test.request_guard();
do $ownership$declare r record;g record;begin
 for r in select c.relname from pg_class c where c.relnamespace='saas_domain_publication_test'::regnamespace and c.relkind='r'loop
  execute format('revoke all on table saas_domain_publication_test.%I from public,anon,authenticated,service_role,app_tenant_runtime',r.relname);
  for g in select distinct coalesce(x.rolname,'PUBLIC')grantee from pg_class c cross join lateral aclexplode(coalesce(c.relacl,acldefault('r',c.relowner)))a
   left join pg_roles x on x.oid=a.grantee where c.relnamespace='saas_domain_publication_test'::regnamespace and c.relname=r.relname and a.grantee<>c.relowner loop
   execute format('revoke all on table saas_domain_publication_test.%I from %s restrict',r.relname,case when g.grantee='PUBLIC'then'public'else quote_ident(g.grantee)end);
  end loop;
  execute format('alter table saas_domain_publication_test.%I enable row level security',r.relname);
  execute format('alter table saas_domain_publication_test.%I force row level security',r.relname);
  execute format('create policy publication_owner on saas_domain_publication_test.%I to saas_control_owner using(true)with check(true)',r.relname);
  execute format('alter table saas_domain_publication_test.%I owner to saas_control_owner',r.relname);
 end loop;
 for r in select p.oid::regprocedure identity from pg_proc p where p.pronamespace='saas_domain_publication_test'::regnamespace loop
  execute format('revoke all on function %s from public,anon,authenticated,service_role,app_tenant_runtime',r.identity);
  for g in select distinct coalesce(x.rolname,'PUBLIC')grantee from pg_proc p cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner)))a
   left join pg_roles x on x.oid=a.grantee where p.oid=r.identity and a.grantee<>p.proowner loop
   execute format('revoke all on function %s from %s restrict',r.identity,case when g.grantee='PUBLIC'then'public'else quote_ident(g.grantee)end);
  end loop;
  execute format('alter function %s owner to saas_control_owner',r.identity);
 end loop;
end$ownership$;
grant usage on schema saas_domain_publication_test to app_tenant_runtime;
set local role saas_control_owner;
grant execute on function saas_domain_publication_test.issue_stepup(uuid,bigint,text,jsonb),saas_domain_publication_test.prepare(uuid,bigint,text,jsonb,text,text),
 saas_domain_publication_test.apply(uuid,bigint,uuid,uuid),saas_domain_publication_test.read_request(uuid,bigint,uuid,uuid),saas_domain_publication_test.scope_revision(uuid,bigint)to app_tenant_runtime;
reset role;
revoke create on schema saas_domain_publication_test from saas_control_owner;
commit;
