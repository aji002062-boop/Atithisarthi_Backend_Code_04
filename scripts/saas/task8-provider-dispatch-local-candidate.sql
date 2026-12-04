-- LOCAL SYNTHETIC CANDIDATE ONLY. No target installation or activation.
-- Additive discovery over durable TEST intents/inbox; original RPCs own claims.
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
 or to_regnamespace('saas_provider_dispatch_test')is not null
 or to_regprocedure('saas_billing_test.gate()')is null
 or to_regprocedure('saas_billing_test.dispatch_claim(uuid)')is null
 or to_regprocedure('saas_billing_test.reconcile_claim(uuid)')is null
 or not exists(select from pg_roles where rolname='saas_control_owner'and not rolcanlogin and not rolinherit
  and not rolsuper and not rolbypassrls and not rolcreatedb and not rolcreaterole and not rolreplication)
 then raise exception 'TASK8_PROVIDER_DISPATCH_LOCAL_SYNTHETIC_DATABASE_REQUIRED';end if;
end $guard$;
create schema saas_provider_dispatch_test;
revoke all on schema saas_provider_dispatch_test from public,anon,authenticated,service_role,app_tenant_runtime;
do $schema_acl$declare g record;begin
 for g in select distinct coalesce(r.rolname,'PUBLIC')grantee from pg_namespace n
  cross join lateral aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner)))a left join pg_roles r on r.oid=a.grantee
  where n.nspname='saas_provider_dispatch_test'and a.grantee<>n.nspowner loop
  execute format('revoke all on schema saas_provider_dispatch_test from %s restrict',case when g.grantee='PUBLIC'then'public'else quote_ident(g.grantee)end);
 end loop;
end $schema_acl$;
grant usage,create on schema saas_provider_dispatch_test to saas_control_owner;
create table saas_provider_dispatch_test.settings(
 singleton boolean primary key default true check(singleton),
 enabled boolean not null default false,
 mode text not null default 'test'check(mode='test'),
 production_activation boolean not null default false check(not production_activation)
);
insert into saas_provider_dispatch_test.settings(singleton)values(true);
create function saas_provider_dispatch_test.discover(p_kind text,p_limit integer)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_now timestamptz;v_ids jsonb;
begin
 if p_kind is null or p_kind not in('intent','inbox')then raise exception 'TASK8_PROVIDER_DISPATCH_KIND_INVALID';end if;
 if p_limit is null or p_limit<1 or p_limit>10 then
  raise exception 'TASK8_PROVIDER_DISPATCH_LIMIT_INVALID';end if;
 if not exists(select from saas_provider_dispatch_test.settings where singleton and enabled and mode='test'and not production_activation)
 then raise exception 'TASK8_PROVIDER_DISPATCH_DISABLED';end if;
 if current_setting('transaction_isolation')<>'read committed'then raise exception 'TASK8_PROVIDER_DISPATCH_FRESH_TRANSACTION_REQUIRED';end if;
 perform 1 from saas_control.runtime_config where singleton for share;
 perform 1 from saas_billing_test.settings where singleton for share;
 perform saas_billing_test.gate();
 perform 1 from saas_provider_dispatch_test.settings where singleton for share;
 if not exists(select from saas_provider_dispatch_test.settings where singleton and enabled and mode='test'and not production_activation)
 then raise exception 'TASK8_PROVIDER_DISPATCH_DISABLED';end if;
 v_now:=clock_timestamp();
 -- Discovery is not a lease or I/O authority. Original claim RPCs recheck
 -- current authority and commit before the workflow contacts any provider.
 if p_kind='intent'then
  select coalesce(jsonb_agg(q.id order by q.created_at,q.id),'[]'::jsonb)into v_ids
  from(select i.id,i.created_at from saas_billing_test.intents i
   join saas_billing_test.bindings b on b.id=i.binding_id and b.account_id=i.account_id and b.enabled and b.mode='test'
   join saas_billing_test.plan_mappings m on m.id=i.plan_mapping_id and m.binding_id=i.binding_id
   where(i.state='dispatching'and i.lease_until<=v_now)
    or(i.state='ready'and(i.operation='cancel'or exists(select from saas_control.subscriptions s where s.tenant_id=i.tenant_id
      and s.contract_id=i.contract_id and s.cancelled_at is null and s.status not in('cancelled','suspended'))))
   order by i.created_at,i.id limit p_limit)q;
 else
  select coalesce(jsonb_agg(q.id order by q.created_at,q.id),'[]'::jsonb)into v_ids
  from(select e.id,e.created_at from saas_billing_test.inbox e
   left join saas_billing_test.intents i on i.id=e.intent_id and i.account_id=e.account_id and i.operation='initiate'and i.state='bound'
    and i.provider_subscription_id=e.provider_subscription_id and i.binding_id=e.binding_id
   left join saas_billing_test.bindings b on b.id=i.binding_id and b.account_id=e.account_id and b.enabled and b.mode='test'
   left join saas_billing_test.plan_mappings m on m.id=i.plan_mapping_id and m.binding_id=e.binding_id
   where e.state in('pending','processing')and(e.lease_until is null or e.lease_until<=v_now)
    and(e.attempts>=5 or(i.id is not null and b.id is not null and m.id is not null))
   order by e.created_at,e.id limit p_limit)q;
 end if;
 return jsonb_build_object('kind',p_kind,'jobIds',v_ids,'mode','test','productionBillingEnabled',false);
end$$;
do $ownership$
declare g record;
begin
 for g in select distinct coalesce(r.rolname,'PUBLIC')grantee from pg_class c
  cross join lateral aclexplode(coalesce(c.relacl,acldefault('r',c.relowner)))a left join pg_roles r on r.oid=a.grantee
  where c.oid='saas_provider_dispatch_test.settings'::regclass and a.grantee<>c.relowner loop
  execute format('revoke all on table saas_provider_dispatch_test.settings from %s restrict',case when g.grantee='PUBLIC'then'public'else quote_ident(g.grantee)end);
 end loop;
 alter table saas_provider_dispatch_test.settings enable row level security;
 alter table saas_provider_dispatch_test.settings force row level security;
 create policy dispatch_owner on saas_provider_dispatch_test.settings to saas_control_owner using(true)with check(true);
 alter table saas_provider_dispatch_test.settings owner to saas_control_owner;
 for g in select distinct coalesce(r.rolname,'PUBLIC')grantee from pg_proc p
  cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner)))a left join pg_roles r on r.oid=a.grantee
  where p.oid='saas_provider_dispatch_test.discover(text,integer)'::regprocedure and a.grantee<>p.proowner loop
  execute format('revoke all on function saas_provider_dispatch_test.discover(text,integer) from %s restrict',case when g.grantee='PUBLIC'then'public'else quote_ident(g.grantee)end);
 end loop;
 alter function saas_provider_dispatch_test.discover(text,integer)owner to saas_control_owner;
end $ownership$;
grant usage on schema saas_provider_dispatch_test to app_tenant_runtime;
set local role saas_control_owner;
grant execute on function saas_provider_dispatch_test.discover(text,integer)to app_tenant_runtime;
reset role;
revoke create on schema saas_provider_dispatch_test from saas_control_owner;
commit;
