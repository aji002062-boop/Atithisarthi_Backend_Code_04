-- LOCAL SYNTHETIC CANDIDATE ONLY. Not a target installer or activation path.
-- Persists approved DNS/TLS observations without changing accepted domain rows.
begin;
set local lock_timeout='2s';
set local statement_timeout='30s';
set local search_path=pg_catalog;
do $guard$
begin
 if current_database() !~ '^task8_disposable_provider_[0-9]+_[0-9a-f]+$'
 or current_setting('app.task8_disposable',true)is distinct from'task8_synthetic_only'
 or current_setting('port')<>'55458'or current_setting('listen_addresses')<>'127.0.0.1'
 or current_user<>'postgres'or not exists(select from pg_roles where rolname=current_user and rolsuper)
 or to_regnamespace('saas_domains_test')is not null
 or to_regprocedure('saas_control.authorize(uuid,bigint,text,uuid)')is null
 or to_regclass('saas_control.domains')is null
 or not exists(select from pg_roles where rolname='saas_control_owner'and not rolcanlogin and not rolinherit
  and not rolsuper and not rolbypassrls and not rolcreatedb and not rolcreaterole and not rolreplication)
 then raise exception 'TASK8_DOMAIN_LOCAL_SYNTHETIC_DATABASE_REQUIRED';end if;
end $guard$;
create schema saas_domains_test;
revoke all on schema saas_domains_test from public,anon,authenticated,service_role,app_tenant_runtime;

create function saas_domains_test.fail(p_code text)returns void language plpgsql set search_path=pg_catalog as $$
begin raise exception using message=p_code,errcode='P0001';end$$;
create function saas_domains_test.strict_host(p_host text)returns boolean language sql immutable set search_path=pg_catalog as $$
 select coalesce(length($1)between 4 and 253
  and $1 collate "C" ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'
  and split_part(reverse($1),'.',1) ~ '[a-z]'
  and not exists(select from unnest(array['alt','arpa','example','example.com','example.net','example.org','internal','invalid','local','localhost','onion','test'])suffix
   where $1=suffix or right($1,length(suffix)+1)='.'||suffix),false)
$$;
create function saas_domains_test.utc_ms(p_time timestamptz)returns text language sql stable set search_path=pg_catalog as $$
 select to_char($1 at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
$$;
create function saas_domains_test.observation_reason(p_code text)returns boolean language sql immutable set search_path=pg_catalog as $$
 select coalesce($1=any(array['TASK8_DOMAIN_PROBE_OBSERVED','TASK8_DOMAIN_PROBE_UNAUTHORIZED','TASK8_DOMAIN_PROBE_CLOCK_INVALID',
 'TASK8_DOMAIN_PROBE_DEADLINE','TASK8_DOMAIN_PROBE_JOB_EXPIRED','TASK8_DOMAIN_PROBE_DNS_RESPONSE_INVALID','TASK8_DOMAIN_PROBE_DNS_UNAVAILABLE',
 'TASK8_DOMAIN_PROBE_ADDRESS_MISSING','TASK8_DOMAIN_PROBE_ADDRESS_LIMIT','TASK8_DOMAIN_PROBE_ADDRESS_UNSAFE','TASK8_DOMAIN_PROBE_TLS_UNVERIFIED',
 'TASK8_DOMAIN_PROBE_REMOTE_ADDRESS_MISMATCH','TASK8_DOMAIN_PROBE_TLS_PROTOCOL_INVALID','TASK8_DOMAIN_PROBE_TLS_HOSTNAME_MISMATCH',
 'TASK8_DOMAIN_PROBE_TLS_CERTIFICATE_EXPIRED','TASK8_DOMAIN_PROBE_HTTP_STATUS_INVALID','TASK8_DOMAIN_PROBE_HTTP_ENCODING_INVALID',
 'TASK8_DOMAIN_PROBE_BODY_LIMIT','TASK8_DOMAIN_PROBE_HTTP_RESPONSE_INCOMPLETE','TASK8_DOMAIN_PROBE_MANIFEST_MISMATCH',
 'TASK8_DOMAIN_PROBE_HTTP_UNAVAILABLE','TASK8_DOMAIN_PROBE_TRANSPORT_INVALID','TASK8_DOMAIN_PROBE_RESOLVER_INVALID','TASK8_DOMAIN_PROBE_TXT_LIMIT',
 'TASK8_DOMAIN_PROBE_OWNERSHIP_UNVERIFIED','TASK8_DOMAIN_PROBE_CNAME_LIMIT','TASK8_DOMAIN_PROBE_INGRESS_UNVERIFIED','TASK8_DOMAIN_PROBE_CNAME_UNSAFE',
 'TASK8_DOMAIN_PROBE_CNAME_LOOP','TASK8_DOMAIN_PROBE_INGRESS_ADDRESS_MISMATCH','TASK8_DOMAIN_PROBE_UNAVAILABLE']),false)
$$;
create table saas_domains_test.settings(
 singleton boolean primary key default true check(singleton),enabled boolean not null default false,
 mode text not null default 'test'check(mode='test'),production_activation boolean not null default false check(not production_activation),
 expected_ingress text check(expected_ingress is null or saas_domains_test.strict_host(expected_ingress)),
 expected_manifest_sha256 text check(expected_manifest_sha256 is null or expected_manifest_sha256 ~ '^[a-f0-9]{64}$'),
 configuration_revision integer not null default 1 check(configuration_revision>0),
 check(not enabled or(expected_ingress is not null and expected_manifest_sha256 is not null))
);
insert into saas_domains_test.settings(singleton)values(true);
create table saas_domains_test.domain_revisions(
 domain_id uuid primary key references saas_control.domains(id),
 current_revision integer not null default 0 check(current_revision>=0),current_job_id uuid
);
create table saas_domains_test.jobs(
 id uuid primary key default gen_random_uuid(),tenant_id uuid not null references saas_control.tenant_lifecycle(tenant_id),
 domain_id uuid not null references saas_control.domains(id),property_id bigint not null,hostname text not null check(saas_domains_test.strict_host(hostname)),
 revision integer not null check(revision>0),challenge_digest text not null check(challenge_digest ~ '^[a-f0-9]{64}$'),
 claim_challenge_digest text not null check(claim_challenge_digest ~ '^[a-f0-9]{64}$'),
 dns_name text not null check(dns_name='_saas-verify.'||hostname and length(dns_name)<=253),
 expires_at timestamptz not null,expected_ingress text not null check(saas_domains_test.strict_host(expected_ingress)),
 expected_manifest_sha256 text not null check(expected_manifest_sha256 ~ '^[a-f0-9]{64}$'),configuration_revision integer not null check(configuration_revision>0),
 policy text not null default 'TXT_24H_EVIDENCE_5M_V1'check(policy='TXT_24H_EVIDENCE_5M_V1'),
 actor_id bigint not null references public.admin_users(id),reason text not null check(length(btrim(reason))between 8 and 500),
 state text not null default 'pending'check(state in('pending','checking','verified','held','failed','superseded','expired')),
 fence uuid,lease_until timestamptz,attempts integer not null default 0 check(attempts between 0 and 5),
 created_at timestamptz not null default clock_timestamp(),
 unique(domain_id,revision),unique(domain_id,id),foreign key(tenant_id,property_id)references public.hotels(tenant_id,id),
 check((state='checking'and fence is not null and lease_until is not null)or(state<>'checking'and fence is null and lease_until is null)),
 check(expires_at>created_at)
);
alter table saas_domains_test.domain_revisions add foreign key(domain_id,current_job_id)references saas_domains_test.jobs(domain_id,id);
-- Private equal-retry response is the only stored plaintext challenge. It is
-- available solely through the live authorized request RPC, never read/audit.
create table saas_domains_test.request_keys(
 actor_id bigint not null references public.admin_users(id),key text not null check(key ~ '^[A-Za-z0-9._:-]{8,120}$'),
 payload_digest text not null check(payload_digest ~ '^[a-f0-9]{64}$'),job_id uuid not null unique references saas_domains_test.jobs(id),
 response jsonb not null check(jsonb_typeof(response)='object'and octet_length(response::text)<=4000),
 created_at timestamptz not null default clock_timestamp(),primary key(actor_id,key)
);
create table saas_domains_test.evidence(
 id uuid primary key default gen_random_uuid(),job_id uuid not null unique references saas_domains_test.jobs(id),fence uuid not null,lease_until timestamptz not null,
 result_digest text not null check(result_digest ~ '^[a-f0-9]{64}$'),observation_digest text not null check(observation_digest ~ '^[a-f0-9]{64}$'),
 state text not null check(state in('verified','held','failed')),reason_code text not null check(saas_domains_test.observation_reason(reason_code)),
 ownership_verified boolean not null,public_addresses_verified boolean not null,ingress_verified boolean not null,tls_ready boolean not null,frontend_build_verified boolean not null,
 property_routing_verified boolean not null default false check(not property_routing_verified),public_activation_approved boolean not null default false check(not public_activation_approved),
 observed_at timestamptz not null,valid_until timestamptz not null check(valid_until>observed_at and valid_until<=observed_at+interval'5 minutes'),
 created_at timestamptz not null default clock_timestamp()
);
create table saas_domains_test.audit(
 id uuid primary key default gen_random_uuid(),job_id uuid not null references saas_domains_test.jobs(id),tenant_id uuid not null references saas_control.tenant_lifecycle(tenant_id),
 domain_id uuid not null references saas_control.domains(id),actor_id bigint references public.admin_users(id),
 action text not null check(action in('request.created','request.superseded','lease.claimed','lease.exhausted','observation.verified','observation.held','observation.failed')),
 reason_code text check(reason_code ~ '^TASK8_DOMAIN_[A-Z_]{1,80}$'),created_at timestamptz not null default clock_timestamp()
);
create index domain_job_scope on saas_domains_test.jobs(tenant_id,domain_id,revision);

create function saas_domains_test.gate(p_lock boolean default false)returns void language plpgsql set search_path=pg_catalog as $$
begin
 if p_lock then
  perform 1 from saas_control.runtime_config where singleton for share;
  perform 1 from saas_domains_test.settings where singleton for share;
 end if;
 if not exists(select from saas_control.runtime_config where singleton and enabled and not production_activation and provider_mode='mock_test')
 or not exists(select from saas_domains_test.settings where singleton and enabled and mode='test'and not production_activation
  and expected_ingress is not null and expected_manifest_sha256 is not null)
 then perform saas_domains_test.fail('TASK8_DOMAIN_DISABLED');end if;
end$$;
create function saas_domains_test.payload(p_payload jsonb,p_request boolean)returns void language plpgsql set search_path=pg_catalog as $$
begin
 perform saas_control.shape(p_payload,case when p_request then array['tenantId','domainId','reason']else array['tenantId','domainId']end);
 if exists(select from unnest(array['tenantId','domainId'])k where jsonb_typeof(p_payload->k)is distinct from'string'
  or p_payload->>k !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')
 or(p_request and(jsonb_typeof(p_payload->'reason')is distinct from'string'or length(btrim(p_payload->>'reason'))not between 8 and 500))
 then perform saas_domains_test.fail('TASK8_DOMAIN_REQUEST_INVALID');end if;
end$$;
create function saas_domains_test.assert_current(p_job saas_domains_test.jobs)returns void language plpgsql set search_path=pg_catalog as $$
begin
 if not exists(select from saas_domains_test.settings s where s.singleton and s.configuration_revision=p_job.configuration_revision
  and s.expected_ingress=p_job.expected_ingress and s.expected_manifest_sha256=p_job.expected_manifest_sha256)
 then perform saas_domains_test.fail('TASK8_DOMAIN_CONFIG_CHANGED');end if;
 if not exists(select from saas_domains_test.domain_revisions r where r.domain_id=p_job.domain_id and r.current_job_id=p_job.id and r.current_revision=p_job.revision)
 then perform saas_domains_test.fail('TASK8_DOMAIN_JOB_STALE');end if;
 if not exists(select from saas_control.domains d join saas_control.tenant_lifecycle l on l.tenant_id=d.tenant_id and l.property_id=d.property_id
  where d.id=p_job.domain_id and d.tenant_id=p_job.tenant_id and d.property_id=p_job.property_id and d.hostname=p_job.hostname
  and d.challenge_digest=p_job.claim_challenge_digest and d.state<>'revoked')
 then perform saas_domains_test.fail('TASK8_DOMAIN_CLAIM_CHANGED');end if;
 if p_job.expires_at<=clock_timestamp()then perform saas_domains_test.fail('TASK8_DOMAIN_JOB_EXPIRED');end if;
end$$;
create function saas_domains_test.worker_job(p_job saas_domains_test.jobs)returns jsonb language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('jobId',p_job.id,'state',p_job.state,'fence',p_job.fence,
 'job',jsonb_build_object('domainId',p_job.domain_id,'tenantId',p_job.tenant_id,'propertyId',p_job.property_id::text,
  'hostname',p_job.hostname,'challengeDigest',p_job.challenge_digest,'revision',p_job.revision,'expiresAt',saas_domains_test.utc_ms(p_job.expires_at)),
 'expectedIngress',p_job.expected_ingress,'expectedManifestSha256',p_job.expected_manifest_sha256,'configurationRevision',p_job.configuration_revision)
$$;
create function saas_domains_test.safe_state(p_job saas_domains_test.jobs,p_now timestamptz default clock_timestamp())returns text language plpgsql set search_path=pg_catalog as $$
begin
 if p_job.state='superseded'then return'superseded';end if;
 if p_job.expires_at<=p_now then return'expired';end if;
 if not exists(select from saas_domains_test.settings where singleton and configuration_revision=p_job.configuration_revision
  and expected_ingress=p_job.expected_ingress and expected_manifest_sha256=p_job.expected_manifest_sha256)
 or not exists(select from saas_domains_test.domain_revisions where domain_id=p_job.domain_id and current_job_id=p_job.id and current_revision=p_job.revision)
 or not exists(select from saas_control.domains d join saas_control.tenant_lifecycle l on l.tenant_id=d.tenant_id and l.property_id=d.property_id
  where d.id=p_job.domain_id and d.tenant_id=p_job.tenant_id and d.property_id=p_job.property_id and d.hostname=p_job.hostname
  and d.challenge_digest=p_job.claim_challenge_digest and d.state<>'revoked')then return'held';end if;
 if p_job.state='verified'and not exists(select from saas_domains_test.evidence where job_id=p_job.id and valid_until>p_now)
 then return'expired';end if;
 return p_job.state;
end$$;

create function saas_domains_test.request(p_session uuid,p_version bigint,p_payload jsonb,p_key text)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_actor bigint;v_tenant uuid;v_domain uuid;v_digest text;v_prior saas_domains_test.request_keys;v_d saas_control.domains;
 v_config saas_domains_test.settings;v_revision saas_domains_test.domain_revisions;v_job saas_domains_test.jobs;v_old saas_domains_test.jobs;
 v_challenge text;v_now timestamptz;v_result jsonb;
begin
 perform saas_domains_test.gate(true);perform saas_domains_test.payload(p_payload,true);
 v_tenant:=(p_payload->>'tenantId')::uuid;v_domain:=(p_payload->>'domainId')::uuid;
 v_actor:=saas_control.authorize(p_session,p_version,'domains.observe',v_tenant);v_digest:=saas_control.digest(p_payload);
 if p_key is null or p_key!~'^[A-Za-z0-9._:-]{8,120}$'then perform saas_domains_test.fail('TASK8_DOMAIN_IDEMPOTENCY_REQUIRED');end if;
 perform pg_advisory_xact_lock(hashtextextended('task8-domain-request:'||v_actor::text||':'||p_key,0));
 select * into v_prior from saas_domains_test.request_keys where actor_id=v_actor and key=p_key;
 if found then
  if v_prior.payload_digest<>v_digest then perform saas_domains_test.fail('TASK8_DOMAIN_IDEMPOTENCY_CONFLICT');end if;
  perform 1 from saas_control.tenant_lifecycle where tenant_id=v_tenant for share;
  perform 1 from saas_control.domains where id=v_domain and tenant_id=v_tenant for share;
  select * into v_job from saas_domains_test.jobs where id=v_prior.job_id for share;
  return v_prior.response||jsonb_build_object('duplicate',true,'state',saas_domains_test.safe_state(v_job));
 end if;
 perform 1 from saas_control.tenant_lifecycle where tenant_id=v_tenant for update;
 select * into v_d from saas_control.domains where id=v_domain and tenant_id=v_tenant for update;
 if not found or v_d.state='revoked'or not saas_domains_test.strict_host(v_d.hostname)or length('_saas-verify.'||v_d.hostname)>253
 or not exists(select from saas_control.tenant_lifecycle where tenant_id=v_tenant and property_id=v_d.property_id)
 then perform saas_domains_test.fail('TASK8_DOMAIN_CLAIM_CHANGED');end if;
 insert into saas_domains_test.domain_revisions(domain_id)values(v_domain)on conflict(domain_id)do nothing;
 select * into v_revision from saas_domains_test.domain_revisions where domain_id=v_domain for update;
 if v_revision.current_revision=2147483647 then perform saas_domains_test.fail('TASK8_DOMAIN_REVISION_LIMIT');end if;
 if v_revision.current_job_id is not null then
  update saas_domains_test.jobs set state='superseded',fence=null,lease_until=null where id=v_revision.current_job_id returning * into v_old;
  insert into saas_domains_test.audit(job_id,tenant_id,domain_id,actor_id,action)values(v_old.id,v_tenant,v_domain,v_actor,'request.superseded');
 end if;
 select * into v_config from saas_domains_test.settings where singleton;
 v_now:=date_trunc('milliseconds',clock_timestamp());v_challenge:='saas-verify-'||gen_random_uuid()::text;
 insert into saas_domains_test.jobs(tenant_id,domain_id,property_id,hostname,revision,challenge_digest,claim_challenge_digest,dns_name,expires_at,
  expected_ingress,expected_manifest_sha256,configuration_revision,actor_id,reason,created_at)
 values(v_tenant,v_domain,v_d.property_id,v_d.hostname,v_revision.current_revision+1,encode(sha256(convert_to(v_challenge,'UTF8')),'hex'),v_d.challenge_digest,
  '_saas-verify.'||v_d.hostname,v_now+interval'24 hours',v_config.expected_ingress,v_config.expected_manifest_sha256,v_config.configuration_revision,v_actor,p_payload->>'reason',v_now)
 returning * into v_job;
 update saas_domains_test.domain_revisions set current_revision=v_job.revision,current_job_id=v_job.id where domain_id=v_domain;
 v_result:=jsonb_build_object('jobId',v_job.id,'state','pending','revision',v_job.revision,'dnsName',v_job.dns_name,'dnsChallenge',v_challenge,
  'expiresAt',saas_domains_test.utc_ms(v_job.expires_at),'duplicate',false,'mode','test','publicActivationApproved',false);
 insert into saas_domains_test.request_keys(actor_id,key,payload_digest,job_id,response)values(v_actor,p_key,v_digest,v_job.id,v_result);
 insert into saas_domains_test.audit(job_id,tenant_id,domain_id,actor_id,action)values(v_job.id,v_tenant,v_domain,v_actor,'request.created');
 return v_result;
end$$;

create function saas_domains_test.claim(p_job uuid)returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare v_j saas_domains_test.jobs;
begin
 perform saas_domains_test.gate(true);select * into v_j from saas_domains_test.jobs where id=p_job;
 if not found then perform saas_domains_test.fail('TASK8_DOMAIN_JOB_NOT_FOUND');end if;
 perform 1 from saas_control.tenant_lifecycle where tenant_id=v_j.tenant_id for update;
 perform 1 from saas_control.domains where id=v_j.domain_id for update;
 select * into v_j from saas_domains_test.jobs where id=p_job for update;
 perform saas_domains_test.assert_current(v_j);
 if v_j.state not in('pending','checking')or(v_j.state='checking'and v_j.lease_until>clock_timestamp())
 then return jsonb_build_object('jobId',v_j.id,'state',v_j.state);end if;
 if v_j.attempts>=5 then
  update saas_domains_test.jobs set state='held',fence=null,lease_until=null where id=p_job returning * into v_j;
  insert into saas_domains_test.audit(job_id,tenant_id,domain_id,action,reason_code)values(v_j.id,v_j.tenant_id,v_j.domain_id,'lease.exhausted','TASK8_DOMAIN_ATTEMPT_LIMIT');
  return jsonb_build_object('jobId',v_j.id,'state','held');
 end if;
 update saas_domains_test.jobs set state='checking',fence=gen_random_uuid(),lease_until=clock_timestamp()+interval'30 seconds',attempts=attempts+1
 where id=p_job returning * into v_j;
 insert into saas_domains_test.audit(job_id,tenant_id,domain_id,action)values(v_j.id,v_j.tenant_id,v_j.domain_id,'lease.claimed');
 return saas_domains_test.worker_job(v_j);
end$$;
create function saas_domains_test.fenced_job(p_job uuid,p_fence uuid)returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare v_j saas_domains_test.jobs;
begin
 perform saas_domains_test.gate(true);select * into v_j from saas_domains_test.jobs where id=p_job;
 if not found then perform saas_domains_test.fail('TASK8_DOMAIN_JOB_NOT_FOUND');end if;
 -- A read used as I/O authority must reject stale repeatable-read snapshots.
 perform 1 from saas_control.tenant_lifecycle where tenant_id=v_j.tenant_id for share;
 perform 1 from saas_control.domains where id=v_j.domain_id for share;
 select * into v_j from saas_domains_test.jobs where id=p_job for share;
 perform saas_domains_test.assert_current(v_j);
 if v_j.state<>'checking'or v_j.fence is distinct from p_fence or p_fence is null or v_j.lease_until is null or v_j.lease_until<=clock_timestamp()
 then perform saas_domains_test.fail('TASK8_DOMAIN_LEASE_STALE');end if;
 return saas_domains_test.worker_job(v_j);
end$$;

create function saas_domains_test.parse_observation_time(p_value text)returns timestamptz language plpgsql set search_path=pg_catalog as $$
declare v_time timestamptz;
begin
 if p_value is null or p_value!~'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'
 then perform saas_domains_test.fail('TASK8_DOMAIN_RESULT_INVALID');end if;
 begin v_time:=p_value::timestamptz;exception when invalid_datetime_format or datetime_field_overflow then perform saas_domains_test.fail('TASK8_DOMAIN_RESULT_INVALID');end;
 if saas_domains_test.utc_ms(v_time)is distinct from p_value then perform saas_domains_test.fail('TASK8_DOMAIN_RESULT_INVALID');end if;
 return v_time;
end$$;
create function saas_domains_test.finish(p_job uuid,p_fence uuid,p_result jsonb)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_j saas_domains_test.jobs;v_e saas_domains_test.evidence;v_digest text;v_observed timestamptz;v_until timestamptz;v_now timestamptz;
 v_own boolean;v_address boolean;v_ingress boolean;v_tls boolean;v_build boolean;v_verified boolean;v_state text;v_code text;
begin
 perform saas_domains_test.gate(true);select * into v_j from saas_domains_test.jobs where id=p_job;
 if not found then perform saas_domains_test.fail('TASK8_DOMAIN_JOB_NOT_FOUND');end if;
 perform 1 from saas_control.tenant_lifecycle where tenant_id=v_j.tenant_id for update;
 perform 1 from saas_control.domains where id=v_j.domain_id for update;
 select * into v_j from saas_domains_test.jobs where id=p_job for update;
 perform saas_domains_test.assert_current(v_j);v_now:=clock_timestamp();
 perform saas_control.shape(p_result,array['domainId','tenantId','propertyId','revision','hostname','ownershipVerified','publicAddressesVerified',
  'ingressVerified','tlsReady','frontendBuildVerified','propertyRoutingVerified','reasonCode','observedAt','validUntil','publicActivationApproved','evidenceDigest']);
 v_digest:=saas_control.digest(p_result);
 select * into v_e from saas_domains_test.evidence where job_id=p_job;
 if found then
  if p_fence is null or p_fence is distinct from v_e.fence or v_e.lease_until<=v_now or v_e.valid_until<=v_now
  then perform saas_domains_test.fail('TASK8_DOMAIN_LEASE_STALE');end if;
  if v_e.result_digest<>v_digest then perform saas_domains_test.fail('TASK8_DOMAIN_EVIDENCE_CONFLICT');end if;
  return jsonb_build_object('jobId',p_job,'state',v_e.state,'evidenceId',v_e.id,'duplicate',true,'propertyRoutingVerified',false,'publicActivationApproved',false);
 end if;
 if v_j.state<>'checking'or p_fence is null or v_j.fence is distinct from p_fence or v_j.lease_until is null or v_j.lease_until<=v_now
 then perform saas_domains_test.fail('TASK8_DOMAIN_LEASE_STALE');end if;
 if exists(select from unnest(array['domainId','tenantId','propertyId','hostname','reasonCode','observedAt','validUntil','evidenceDigest'])k where jsonb_typeof(p_result->k)is distinct from'string')
 or jsonb_typeof(p_result->'revision')is distinct from'number'or p_result->>'revision'is distinct from v_j.revision::text
 or p_result->>'domainId'is distinct from v_j.domain_id::text or p_result->>'tenantId'is distinct from v_j.tenant_id::text
 or p_result->>'propertyId'is distinct from v_j.property_id::text or p_result->>'hostname'is distinct from v_j.hostname
 or p_result->>'evidenceDigest'!~'^[a-f0-9]{64}$'or not saas_domains_test.observation_reason(p_result->>'reasonCode')
 or exists(select from unnest(array['ownershipVerified','publicAddressesVerified','ingressVerified','tlsReady','frontendBuildVerified','propertyRoutingVerified','publicActivationApproved'])k
  where jsonb_typeof(p_result->k)is distinct from'boolean')
 or p_result->'propertyRoutingVerified'<>'false'::jsonb or p_result->'publicActivationApproved'<>'false'::jsonb
 then perform saas_domains_test.fail('TASK8_DOMAIN_RESULT_INVALID');end if;
 v_observed:=saas_domains_test.parse_observation_time(p_result->>'observedAt');v_until:=saas_domains_test.parse_observation_time(p_result->>'validUntil');
 if v_observed>v_now or v_observed<v_now-interval'60 seconds'or v_observed<v_j.lease_until-interval'31 seconds'
 or v_until<=v_now or v_until<=v_observed or v_until>v_observed+interval'5 minutes'or v_until>v_j.expires_at
 then perform saas_domains_test.fail('TASK8_DOMAIN_RESULT_INVALID');end if;
 v_own:=(p_result->>'ownershipVerified')::boolean;v_address:=(p_result->>'publicAddressesVerified')::boolean;
 v_ingress:=(p_result->>'ingressVerified')::boolean;v_tls:=(p_result->>'tlsReady')::boolean;v_build:=(p_result->>'frontendBuildVerified')::boolean;
 v_verified:=v_own and v_address and v_ingress and v_tls and v_build;v_code:=p_result->>'reasonCode';
 if(not v_own and(v_address or v_ingress or v_tls or v_build))or(not v_address and(v_ingress or v_tls or v_build))
 or(not v_ingress and(v_tls or v_build))or(not v_tls and v_build)
 or(v_verified and v_code<>'TASK8_DOMAIN_PROBE_OBSERVED')or(not v_verified and v_code='TASK8_DOMAIN_PROBE_OBSERVED')
 then perform saas_domains_test.fail('TASK8_DOMAIN_RESULT_INVALID');end if;
 v_state:=case when v_verified then'verified'when v_code in('TASK8_DOMAIN_PROBE_DNS_UNAVAILABLE','TASK8_DOMAIN_PROBE_DEADLINE','TASK8_DOMAIN_PROBE_HTTP_UNAVAILABLE',
  'TASK8_DOMAIN_PROBE_UNAVAILABLE','TASK8_DOMAIN_PROBE_UNAUTHORIZED','TASK8_DOMAIN_PROBE_INGRESS_UNVERIFIED','TASK8_DOMAIN_PROBE_OWNERSHIP_UNVERIFIED','TASK8_DOMAIN_PROBE_ADDRESS_MISSING')then'held'else'failed'end;
 insert into saas_domains_test.evidence(job_id,fence,lease_until,result_digest,observation_digest,state,reason_code,ownership_verified,public_addresses_verified,
  ingress_verified,tls_ready,frontend_build_verified,observed_at,valid_until)
 values(p_job,p_fence,v_j.lease_until,v_digest,p_result->>'evidenceDigest',v_state,v_code,v_own,v_address,v_ingress,v_tls,v_build,v_observed,v_until)returning * into v_e;
 update saas_domains_test.jobs set state=v_state,fence=null,lease_until=null where id=p_job;
 insert into saas_domains_test.audit(job_id,tenant_id,domain_id,action,reason_code)values(p_job,v_j.tenant_id,v_j.domain_id,'observation.'||v_state,v_code);
 return jsonb_build_object('jobId',p_job,'state',v_state,'evidenceId',v_e.id,'duplicate',false,'propertyRoutingVerified',false,'publicActivationApproved',false);
end$$;

create function saas_domains_test.read(p_session uuid,p_version bigint,p_payload jsonb)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_actor bigint;v_tenant uuid;v_domain uuid;v_d saas_control.domains;v_j saas_domains_test.jobs;v_e saas_domains_test.evidence;
 v_current boolean:=false;v_fresh boolean:=false;v_state text;v_code text;v_now timestamptz;
begin
 perform saas_domains_test.gate(true);perform saas_domains_test.payload(p_payload,false);
 v_tenant:=(p_payload->>'tenantId')::uuid;v_domain:=(p_payload->>'domainId')::uuid;
 v_actor:=saas_control.authorize(p_session,p_version,'domains.observe.read',v_tenant);
 -- Keep state and readiness flags coherent while request/finish are excluded.
 perform 1 from saas_control.tenant_lifecycle where tenant_id=v_tenant for share;
 select * into v_d from saas_control.domains where id=v_domain and tenant_id=v_tenant for share;
 if not found then perform saas_domains_test.fail('TASK8_DOMAIN_CLAIM_CHANGED');end if;
 select j.* into v_j from saas_domains_test.domain_revisions r join saas_domains_test.jobs j on j.id=r.current_job_id
 where r.domain_id=v_domain for share of r,j;
 if v_j.id is not null then
  select * into v_e from saas_domains_test.evidence where job_id=v_j.id;
  v_now:=clock_timestamp();
  v_current:=v_j.tenant_id=v_d.tenant_id and v_j.property_id=v_d.property_id and v_j.hostname=v_d.hostname
   and v_j.claim_challenge_digest=v_d.challenge_digest and v_d.state<>'revoked'
   and exists(select from saas_control.tenant_lifecycle where tenant_id=v_tenant and property_id=v_j.property_id)
   and exists(select from saas_domains_test.settings where singleton and configuration_revision=v_j.configuration_revision
    and expected_ingress=v_j.expected_ingress and expected_manifest_sha256=v_j.expected_manifest_sha256);
  v_fresh:=v_current and v_j.expires_at>v_now and v_e.id is not null and v_e.valid_until>v_now;
  v_state:=saas_domains_test.safe_state(v_j,v_now);
  v_code:=case when not v_current then'TASK8_DOMAIN_JOB_STALE'when v_fresh then v_e.reason_code else null end;
 else v_state:='not_requested';end if;
 return jsonb_build_object('domainId',v_domain,'jobId',v_j.id,'state',v_state,'revision',coalesce(v_j.revision,0),'hostname',v_d.hostname,
  'expiresAt',case when v_j.id is not null then saas_domains_test.utc_ms(v_j.expires_at)end,
  'observedAt',case when v_e.id is not null then saas_domains_test.utc_ms(v_e.observed_at)end,
  'validUntil',case when v_e.id is not null then saas_domains_test.utc_ms(v_e.valid_until)end,
  'ownershipVerified',v_fresh and coalesce(v_e.ownership_verified,false),'publicAddressesVerified',v_fresh and coalesce(v_e.public_addresses_verified,false),
  'ingressVerified',v_fresh and coalesce(v_e.ingress_verified,false),'tlsReady',v_fresh and coalesce(v_e.tls_ready,false),
  'frontendBuildVerified',v_fresh and coalesce(v_e.frontend_build_verified,false),'propertyRoutingVerified',false,'publicActivationApproved',false,'mode','test')
  ||case when v_code is not null then jsonb_build_object('reasonCode',v_code)else'{}'::jsonb end;
end$$;

create function saas_domains_test.immutable()returns trigger language plpgsql set search_path=pg_catalog as $$
begin perform saas_domains_test.fail('TASK8_DOMAIN_IMMUTABLE_RECORD');return null;end$$;
create function saas_domains_test.job_immutable_fields()returns trigger language plpgsql set search_path=pg_catalog as $$
begin
 if tg_op='DELETE'or(to_jsonb(new)-array['state','fence','lease_until','attempts'])is distinct from(to_jsonb(old)-array['state','fence','lease_until','attempts'])
 then perform saas_domains_test.fail('TASK8_DOMAIN_IMMUTABLE_RECORD');end if;return new;
end$$;
create function saas_domains_test.settings_revision()returns trigger language plpgsql set search_path=pg_catalog as $$
begin
 if tg_op='DELETE'or new.configuration_revision<old.configuration_revision
 or((old.expected_ingress is not null or old.expected_manifest_sha256 is not null)
  and(new.expected_ingress is distinct from old.expected_ingress or new.expected_manifest_sha256 is distinct from old.expected_manifest_sha256)
  and new.configuration_revision<=old.configuration_revision)
 then perform saas_domains_test.fail('TASK8_DOMAIN_CONFIG_REVISION_REQUIRED');end if;return new;
end$$;
create trigger immutable_domain_job before update or delete on saas_domains_test.jobs for each row execute function saas_domains_test.job_immutable_fields();
create trigger immutable_domain_request_key before update or delete on saas_domains_test.request_keys for each row execute function saas_domains_test.immutable();
create trigger immutable_domain_evidence before update or delete on saas_domains_test.evidence for each row execute function saas_domains_test.immutable();
create trigger immutable_domain_audit before update or delete on saas_domains_test.audit for each row execute function saas_domains_test.immutable();
create trigger domain_settings_revision before update or delete on saas_domains_test.settings for each row execute function saas_domains_test.settings_revision();
do $ownership$
declare r record;
begin
 for r in select c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='saas_domains_test'and c.relkind='r'loop
  execute format('revoke all on table saas_domains_test.%I from public,anon,authenticated,service_role,app_tenant_runtime',r.relname);
  execute format('alter table saas_domains_test.%I owner to saas_control_owner',r.relname);
  execute format('alter table saas_domains_test.%I enable row level security',r.relname);
  execute format('alter table saas_domains_test.%I force row level security',r.relname);
  execute format('create policy domain_owner on saas_domains_test.%I to saas_control_owner using(true)with check(true)',r.relname);
 end loop;
 for r in select p.oid::regprocedure identity from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='saas_domains_test'loop
  execute format('revoke all on function %s from public,anon,authenticated,service_role,app_tenant_runtime',r.identity);
  execute format('alter function %s owner to saas_control_owner',r.identity);
 end loop;
end $ownership$;
alter schema saas_domains_test owner to saas_control_owner;
grant usage on schema saas_domains_test to app_tenant_runtime;
grant execute on function saas_domains_test.request(uuid,bigint,jsonb,text),saas_domains_test.claim(uuid),saas_domains_test.fenced_job(uuid,uuid),
 saas_domains_test.finish(uuid,uuid,jsonb),saas_domains_test.read(uuid,bigint,jsonb)to app_tenant_runtime;
commit;
