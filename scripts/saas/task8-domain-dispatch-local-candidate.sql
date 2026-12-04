-- LOCAL SYNTHETIC CANDIDATE ONLY. No target installation or activation.
-- Additive discovery over the already durable domain jobs. Existing claim owns leases.
begin;
set local lock_timeout='2s';
set local statement_timeout='30s';
set local search_path=pg_catalog;
do $guard$
begin
 if current_database()!~'^task8_disposable_provider_[0-9]{13}_[0-9a-f]{8}$'
 or current_setting('app.task8_disposable',true)is distinct from'task8_synthetic_only'
 or current_setting('port')<>'55458'or current_setting('listen_addresses')<>'127.0.0.1'
 or current_user<>'postgres'or not exists(select from pg_roles where rolname=current_user and rolsuper)
 or to_regnamespace('saas_domain_dispatch_test')is not null
 or to_regprocedure('saas_domains_test.gate(boolean)')is null
 or to_regclass('saas_domains_test.jobs')is null
 or not exists(select from pg_roles where rolname='saas_control_owner'and not rolcanlogin and not rolinherit
  and not rolsuper and not rolbypassrls and not rolcreatedb and not rolcreaterole and not rolreplication)
 then raise exception 'TASK8_DOMAIN_DISPATCH_LOCAL_SYNTHETIC_DATABASE_REQUIRED';end if;
end $guard$;
create schema saas_domain_dispatch_test;
revoke all on schema saas_domain_dispatch_test from public,anon,authenticated,service_role,app_tenant_runtime;
do $schema_acl$declare g record;begin
 for g in select distinct coalesce(r.rolname,'PUBLIC')grantee from pg_namespace n
  cross join lateral aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner)))a left join pg_roles r on r.oid=a.grantee
  where n.nspname='saas_domain_dispatch_test'and a.grantee<>n.nspowner loop
  execute format('revoke all on schema saas_domain_dispatch_test from %s restrict',case when g.grantee='PUBLIC'then'public'else quote_ident(g.grantee)end);
 end loop;
end $schema_acl$;
grant usage,create on schema saas_domain_dispatch_test to saas_control_owner;
create table saas_domain_dispatch_test.settings(
 singleton boolean primary key default true check(singleton),
 enabled boolean not null default false,
 mode text not null default 'test'check(mode='test'),
 production_activation boolean not null default false check(not production_activation)
);
insert into saas_domain_dispatch_test.settings(singleton)values(true);
create function saas_domain_dispatch_test.discover(p_limit integer)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_now timestamptz;v_ids jsonb;
begin
 if p_limit is null or p_limit<1 or p_limit>10 then
  raise exception 'TASK8_DOMAIN_DISPATCH_LIMIT_INVALID';end if;
 if not exists(select from saas_domain_dispatch_test.settings where singleton and enabled and mode='test'and not production_activation)
 then raise exception 'TASK8_DOMAIN_DISPATCH_DISABLED';end if;
 perform saas_domains_test.gate(true);
 perform 1 from saas_domain_dispatch_test.settings where singleton for share;
 if not exists(select from saas_domain_dispatch_test.settings where singleton and enabled and mode='test'and not production_activation)
 then raise exception 'TASK8_DOMAIN_DISPATCH_DISABLED';end if;
 v_now:=clock_timestamp();
 -- Discovery is not a lease or an authorization to perform I/O. The existing
 -- claim RPC rechecks every stored binding under locks in a new committed transaction.
 select coalesce(jsonb_agg(q.id order by q.created_at,q.id),'[]'::jsonb)into v_ids
 from(select j.id,j.created_at from saas_domains_test.jobs j
  join saas_domains_test.domain_revisions r on r.domain_id=j.domain_id and r.current_job_id=j.id and r.current_revision=j.revision
  join saas_domains_test.settings s on s.singleton and s.configuration_revision=j.configuration_revision
   and s.expected_ingress=j.expected_ingress and s.expected_manifest_sha256=j.expected_manifest_sha256
  join saas_control.domains d on d.id=j.domain_id and d.tenant_id=j.tenant_id and d.property_id=j.property_id
   and d.hostname=j.hostname and d.challenge_digest=j.claim_challenge_digest and d.state<>'revoked'
  join saas_control.tenant_lifecycle l on l.tenant_id=j.tenant_id and l.property_id=j.property_id
   and l.state in('draft','configuring','ready_for_review','approved_for_test')
  where j.expires_at>v_now and j.attempts<5
   and(j.state='pending'or(j.state='checking'and j.lease_until<=v_now))
  order by j.created_at,j.id limit p_limit)q;
 return jsonb_build_object('jobIds',v_ids,'mode','test','publicActivationApproved',false);
end$$;
do $ownership$
declare g record;
begin
 for g in select distinct coalesce(r.rolname,'PUBLIC')grantee from pg_class c
  cross join lateral aclexplode(coalesce(c.relacl,acldefault('r',c.relowner)))a left join pg_roles r on r.oid=a.grantee
  where c.oid='saas_domain_dispatch_test.settings'::regclass and a.grantee<>c.relowner loop
  execute format('revoke all on table saas_domain_dispatch_test.settings from %s restrict',case when g.grantee='PUBLIC'then'public'else quote_ident(g.grantee)end);
 end loop;
 alter table saas_domain_dispatch_test.settings enable row level security;
 alter table saas_domain_dispatch_test.settings force row level security;
 create policy dispatch_owner on saas_domain_dispatch_test.settings to saas_control_owner using(true)with check(true);
 alter table saas_domain_dispatch_test.settings owner to saas_control_owner;
 for g in select distinct coalesce(r.rolname,'PUBLIC')grantee from pg_proc p
  cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner)))a left join pg_roles r on r.oid=a.grantee
  where p.oid='saas_domain_dispatch_test.discover(integer)'::regprocedure and a.grantee<>p.proowner loop
  execute format('revoke all on function saas_domain_dispatch_test.discover(integer) from %s restrict',case when g.grantee='PUBLIC'then'public'else quote_ident(g.grantee)end);
 end loop;
 alter function saas_domain_dispatch_test.discover(integer)owner to saas_control_owner;
end $ownership$;
grant usage on schema saas_domain_dispatch_test to app_tenant_runtime;
set local role saas_control_owner;
grant execute on function saas_domain_dispatch_test.discover(integer)to app_tenant_runtime;
reset role;
revoke create on schema saas_domain_dispatch_test from saas_control_owner;
commit;
