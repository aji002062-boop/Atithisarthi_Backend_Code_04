\set ON_ERROR_STOP on
-- psql only, in an empty disposable PostgreSQL 17 instance as postgres.
begin;
create role saas_control_owner nologin noinherit;
create role app_auth_rpc_owner;
create role app_tenant_runtime;
create role anon;
create role authenticated;
create role service_role;
create schema saas_control authorization saas_control_owner;
create table public.hotels (id bigint primary key, tenant_id uuid, slug text unique, is_active boolean);
create table public.tenants (id uuid primary key, tenant_key text, status text);
grant select on public.hotels,public.tenants to saas_control_owner;
insert into public.tenants values(gen_random_uuid(),'separate-business-key','active'),(gen_random_uuid(),'other','active');
insert into public.hotels select 7,id,'test-hotel',false from public.tenants where tenant_key like 'separate%';
insert into public.hotels select 8,id,'other-property',false from public.tenants where tenant_key='other';
set local role saas_control_owner;
create table saas_control.runtime_config (enabled boolean,production_activation boolean,provider_mode text);
insert into saas_control.runtime_config values(true,false,'mock_test');
create table saas_control.tenant_lifecycle(tenant_id uuid,property_id bigint,state text);
insert into saas_control.tenant_lifecycle select tenant_id,id,case when id=7 then 'approved_for_test' else 'draft' end from public.hotels;
create table saas_control.contracts(id bigint,tenant_id uuid);
insert into saas_control.contracts select id,tenant_id from public.hotels;
create table saas_control.subscriptions(tenant_id uuid,contract_id bigint,status text,period_ends_at timestamptz,grace_ends_at timestamptz);
insert into saas_control.subscriptions select tenant_id,id,'trialing',now()+interval '1 day',now()+interval '2 days' from public.hotels;
create function saas_control.commercial_window_allowed(text,timestamptz,timestamptz,timestamptz)
returns boolean language sql immutable as $$ select coalesce(($1 in ('trialing','test_active','complimentary') and $4<$3) or ($1='cancelled' and $4<$2),false) $$;
create function saas_control.private_demo_eligible(tid uuid,pid bigint,slug text) returns boolean language sql stable security definer set search_path=pg_catalog,saas_control as $$
  -- Original demo gate with no matching IDs. approved_for_test, commercial_window_allowed
  select false and $3 in ('serve-demo-grand','serve-demo-residency') and clock_timestamp()<timestamptz '2027-03-15 09:40:00+00'
$$;
revoke all on function saas_control.private_demo_eligible from public;
grant usage on schema saas_control to app_auth_rpc_owner;
grant execute on function saas_control.private_demo_eligible to app_auth_rpc_owner;
reset role;
create temp table initial as select oid,proacl,prosrc from pg_proc where oid='saas_control.private_demo_eligible(uuid,bigint,text)'::regprocedure;
\ir ../supabase/migrations/20261216060007_approved_test_staff_access.sql

set local role app_auth_rpc_owner;
do $check$ begin
  if has_function_privilege(current_user,'saas_control.original_demo_window(uuid,bigint,text)','execute')
     or has_function_privilege('authenticated','saas_control.private_demo_eligible(uuid,bigint,text)','execute')
  then raise exception 'unexpected privileges'; end if;
end $check$;
reset role;

do $cases$
declare x uuid; y uuid; state_name text;
begin
  select tenant_id into x from public.hotels where id=7;
  select tenant_id into y from public.hotels where id=8;
  assert saas_control.private_demo_eligible(x,7,'test-hotel');
  assert not saas_control.private_demo_eligible(x,7,'other-property');
  assert not saas_control.private_demo_eligible(y,7,'test-hotel');
  assert not saas_control.private_demo_eligible(x,8,'test-hotel');
  assert not saas_control.private_demo_eligible(y,8,'other-property');
  update saas_control.tenant_lifecycle set state='approved_for_test' where property_id=8;
  assert saas_control.private_demo_eligible(y,8,'other-property');
  foreach state_name in array array['draft','configuring','ready_for_review','blocked','suspended','archived'] loop
    update saas_control.tenant_lifecycle set state=state_name where property_id=7;
    assert not saas_control.private_demo_eligible(x,7,'test-hotel');
    assert saas_control.private_demo_eligible(y,8,'other-property');
  end loop;
  update saas_control.tenant_lifecycle set state='approved_for_test' where property_id=7;
  update saas_control.subscriptions set contract_id=8 where tenant_id=x;
  assert not saas_control.private_demo_eligible(x,7,'test-hotel');
  update saas_control.subscriptions set contract_id=7,grace_ends_at=now()-interval '1 second' where tenant_id=x;
  assert not saas_control.private_demo_eligible(x,7,'test-hotel');
  update saas_control.subscriptions set grace_ends_at=now()+interval '1 day',status='suspended' where tenant_id=x;
  assert not saas_control.private_demo_eligible(x,7,'test-hotel');
  update saas_control.subscriptions set status='complimentary' where tenant_id=x;
  assert saas_control.private_demo_eligible(x,7,'test-hotel');
  update saas_control.runtime_config set enabled=false;
  assert not saas_control.private_demo_eligible(x,7,'test-hotel');
  update saas_control.runtime_config set enabled=true,production_activation=true;
  assert not saas_control.private_demo_eligible(x,7,'test-hotel');
  update saas_control.runtime_config set production_activation=false,provider_mode='unrecognized';
  assert not saas_control.private_demo_eligible(x,7,'test-hotel');
  update saas_control.runtime_config set provider_mode='mock_test';
  update public.tenants set status='inactive' where id=x;
  assert not saas_control.private_demo_eligible(x,7,'test-hotel');
  update public.tenants set status='active' where id=x;
  update public.hotels set slug='serve-demo-grand' where id=7;
  assert not saas_control.private_demo_eligible(x,7,'serve-demo-grand');
  assert not exists(select from public.hotels where is_active);
end $cases$;
\ir ../scripts/saas/recovery/restore-approved-test-staff-access.sql
do $verify$ begin
  assert exists(select from initial i join pg_proc p on p.oid=i.oid where p.proacl=i.proacl and p.prosrc=i.prosrc);
  assert to_regprocedure('saas_control.original_demo_window(uuid,bigint,text)') is null;
  assert not exists(select from pg_auth_members where roleid='saas_control_owner'::regrole);
end $verify$;
rollback;
\echo Approval, isolation, commercial restrictions and exact rollback passed
