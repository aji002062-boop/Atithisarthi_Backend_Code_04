create role app_auth_rpc_owner;
create role app_tenant_runtime;
create role saas_control_owner;
create role anon;
create role authenticated;
create role service_role;
create table public.admin_users(id bigint primary key,email text,password_hash text,is_active boolean default true);
alter table public.admin_users enable row level security;
create policy principal on public.admin_users for select to app_auth_rpc_owner using(true);
create table public.auth_sessions(id uuid primary key,admin_user_id bigint,principal_type text,version bigint default 1,revoked_at timestamptz,revoke_reason text,refresh_expires_at timestamptz default now()+interval '7 days',latest_access_expires_at timestamptz default now()+interval '1 hour',created_at timestamptz default now(),last_seen_at timestamptz default now());
create table public.auth_security_events(event_type text,outcome text,principal_type text,principal_id bigint,session_id uuid,safe_context jsonb);
grant select on public.admin_users to app_auth_rpc_owner;
grant select,insert,update on public.auth_sessions to app_auth_rpc_owner;
grant insert on public.auth_security_events to app_auth_rpc_owner;
create table public.tenants(id uuid primary key,display_name text,status text);
create table public.hotels(tenant_id uuid,id bigint,slug text,is_active bool);
grant select on public.hotels,public.tenants,public.auth_sessions to saas_control_owner;
create schema saas_control authorization saas_control_owner;
grant usage on schema saas_control to app_tenant_runtime;
set role saas_control_owner;
create function saas_control.authorize(sid uuid,sv bigint,op text,tid uuid) returns bigint language plpgsql as $$
begin
 if not exists(select from public.auth_sessions s where s.id=sid and s.version=sv and s.revoked_at is null and s.principal_type='platform_admin'
 and (s.admin_user_id=1 or (s.admin_user_id=2 and tid='11111111-1111-4111-8111-111111111111'))) then raise insufficient_privilege; end if;
 return 1;
end $$;
create function saas_control.site_access(uuid,bigint,text,boolean) returns text language sql as $$select 'cash'::text$$;
create table saas_control.invoices(id uuid primary key,number text,tenant_id uuid,contract_id uuid,created_at timestamptz,period_start timestamptz,period_end timestamptz,amount_minor bigint,tax_minor bigint,total_minor bigint,snapshot jsonb,currency text default 'INR');
create table saas_control.credits(tenant_id uuid,invoice_id uuid,created_at timestamptz,amount_minor bigint);
create table saas_control.tenant_lifecycle(tenant_id uuid,property_id bigint,business_type text,state text,previous_routing jsonb,release_domain uuid,verified_owner_id bigint,legacy_enrolled_at timestamptz,private_client_at timestamptz);
create table saas_control.domains(id uuid,property_id bigint,tenant_id uuid,hostname text);
create table saas_control.subscriptions(tenant_id uuid,status text,period_ends_at timestamptz,grace_ends_at timestamptz,contract_id uuid);
create table saas_control.contracts(id uuid,tenant_id uuid,mode text,plan_version_id uuid,snapshot jsonb);
create table saas_control.plan_versions(id uuid,currency text,tax_reviewed boolean,amount_minor bigint,tax_bps integer);
reset role;
create function public.task4_get_admin_login_principal(em text) returns jsonb language sql security definer set search_path=pg_catalog as $$
 select jsonb_build_object('principal_id',id,'email',email,'password_hash',password_hash) from public.admin_users where is_active and email=em
$$;
create function public.task4_create_auth_session(sid uuid,kind text,uid bigint,fid uuid,h bytea,ax timestamptz,rx timestamptz,ua bytea,rid text)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
begin
 insert into public.auth_sessions(id,principal_type,admin_user_id,latest_access_expires_at,refresh_expires_at)
 values(sid,kind,uid,ax,rx);
 return jsonb_build_object('status','created','principal_id',uid,'session_id',sid,'principal_type',kind,'version',1);
end $$;

-- Additions for the subscription tax invoice fixture.
alter table saas_control.tenant_lifecycle add primary key(tenant_id);
alter table saas_control.invoices add column created_by bigint default 1;
create table saas_control.audit_events(actor_id bigint,tenant_id uuid,operation text,before_evidence jsonb,after_evidence jsonb,request_digest text);
grant insert on saas_control.audit_events to saas_control_owner;
create function saas_control.digest(jsonb) returns text language sql as $$select md5($1::text)$$;
create function saas_control.immutable_record() returns trigger language plpgsql as $$begin raise exception 'TASK8_IMMUTABLE_HISTORY';end$$;
