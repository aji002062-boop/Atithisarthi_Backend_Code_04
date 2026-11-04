-- TASK 8 LOCAL CANDIDATE ONLY. Not a production migration or deployment approval.
-- Apply only to an isolated disposable PostgreSQL database after the read-only
-- preflight and source review. Never replay Task 2-7 migration packages with it.
-- Additive: existing identity, ownership, financial records and RLS stay intact.
begin;
set local lock_timeout = '2s';
set local statement_timeout = '30s';

-- Managed operators need not be superusers. Preserve their original authority;
-- ownership transfer uses a transaction-only grantor-specific SET membership.
do $installer$
begin
  perform set_config('saas.task8_installer',current_user,true);
  if not exists(select 1 from pg_catalog.pg_roles where rolname=current_user and (rolsuper or rolcreaterole))
    or not has_database_privilege(current_user,current_database(),'CREATE') then
    raise exception 'TASK8_INSTALLER_AUTHORITY_REQUIRED';
  end if;
end
$installer$;

do $role$
begin
  if not exists (select 1 from pg_catalog.pg_roles where rolname='saas_control_owner') then
    create role saas_control_owner nologin noinherit;
  end if;
  if exists(select 1 from pg_catalog.pg_roles where rolname='saas_control_owner'
    and (rolcanlogin or rolinherit or rolsuper or rolbypassrls or rolcreaterole or rolcreatedb or rolreplication)) then
    raise exception 'TASK8_UNSAFE_OWNER_ROLE';
  end if;
  if exists(select 1 from pg_catalog.pg_auth_members m join pg_catalog.pg_roles r on r.oid=m.member
    where m.roleid=(select oid from pg_catalog.pg_roles where rolname='saas_control_owner')
      and (r.rolname not in('postgres',current_user) or not m.admin_option or m.inherit_option or m.set_option)) then
    raise exception 'TASK8_UNSAFE_OWNER_MEMBERSHIP';
  end if;
  if exists(select 1 from pg_catalog.pg_auth_members m where m.roleid=(select oid from pg_catalog.pg_roles where rolname='saas_control_owner')
    and m.member=(select oid from pg_catalog.pg_roles where rolname=current_user)
    and m.grantor=(select oid from pg_catalog.pg_roles where rolname=current_user)) then
    raise exception 'TASK8_INSTALLER_EXISTING_SELF_GRANT_REQUIRES_REVIEW';
  end if;
  execute format('grant saas_control_owner to %I with admin false, inherit false, set true granted by %I',current_user,current_user);
end
$role$;

create schema saas_control;
revoke all on schema saas_control from public, anon, authenticated, service_role;
grant usage,create on schema saas_control to saas_control_owner;
grant usage on schema saas_control to app_tenant_runtime;

create table saas_control.runtime_config (
  singleton boolean primary key default true check(singleton),
  enabled boolean not null default false,
  production_activation boolean not null default false check(not production_activation),
  provider_mode text not null default 'mock_test' check(provider_mode='mock_test')
);
insert into saas_control.runtime_config(singleton) values(true);

create table saas_control.admin_grants (
  id uuid primary key default gen_random_uuid(),
  admin_user_id bigint not null references public.admin_users(id) on delete restrict,
  action text not null check(action ~ '^[a-z*][a-z0-9._*]{0,79}$'),
  tenant_id uuid references public.tenants(id) on delete restrict,
  expires_at timestamptz,
  revoked_at timestamptz,
  justification text not null check(length(btrim(justification)) between 8 and 500),
  created_at timestamptz not null default now()
);
create index task8_admin_grants_lookup on saas_control.admin_grants(admin_user_id,action,tenant_id);

create table saas_control.tenant_lifecycle (
  tenant_id uuid primary key references public.tenants(id) on delete restrict,
  property_id bigint not null,
  business_type text not null check(business_type in('hotel','restaurant','hotel_restaurant')),
  state text not null default 'draft' check(state in('draft','configuring','ready_for_review','approved_for_test','blocked','suspended','archived')),
  revision bigint not null default 0 check(revision>=0),
  created_by bigint not null references public.admin_users(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key(tenant_id,property_id) references public.hotels(tenant_id,id) on delete restrict
);

create table saas_control.onboarding_steps (
  tenant_id uuid not null references saas_control.tenant_lifecycle(tenant_id) on delete restrict,
  step text not null check(step in('business','plan','property','outlets','rooms','menu','tax','staff','payments','notifications','domain','preview')),
  values jsonb not null check(jsonb_typeof(values)='object' and octet_length(values::text)<=12000),
  revision bigint not null check(revision>0),
  schema_version integer not null default 1 check(schema_version=1),
  updated_at timestamptz not null default now(),
  primary key(tenant_id,step)
);

create table saas_control.plan_versions (
  id uuid primary key default gen_random_uuid(),
  code text not null check(code ~ '^[a-z0-9][a-z0-9_-]{1,49}$'),
  version integer not null check(version>0),
  name text not null check(length(btrim(name)) between 2 and 120),
  amount_minor bigint not null check(amount_minor between 0 and 1000000000000),
  currency text not null check(currency='INR'),
  billing_interval text not null check(billing_interval in('month','year')),
  trial_days integer not null check(trial_days between 0 and 366),
  grace_days integer not null check(grace_days between 0 and 90),
  tax_bps integer not null check(tax_bps between 0 and 10000),
  tax_reviewed boolean not null default false,
  capabilities jsonb not null check(jsonb_typeof(capabilities)='object'),
  limits jsonb not null check(jsonb_typeof(limits)='object'),
  retired_at timestamptz,
  created_by bigint not null references public.admin_users(id) on delete restrict,
  created_at timestamptz not null default now(),
  unique(code,version)
);

create table saas_control.contracts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references saas_control.tenant_lifecycle(tenant_id) on delete restrict,
  plan_version_id uuid not null references saas_control.plan_versions(id) on delete restrict,
  snapshot jsonb not null check(jsonb_typeof(snapshot)='object'),
  mode text not null check(mode in('trial','paid','complimentary')),
  starts_at timestamptz not null,
  ends_at timestamptz not null check(ends_at>starts_at),
  created_by bigint not null references public.admin_users(id) on delete restrict,
  created_at timestamptz not null default now(),
  unique(tenant_id,id)
);
create table saas_control.subscriptions (
  tenant_id uuid primary key references saas_control.tenant_lifecycle(tenant_id) on delete restrict,
  contract_id uuid not null,
  status text not null check(status in('trialing','pending_payment','test_active','complimentary','cancelled','suspended')),
  trial_ends_at timestamptz,
  period_ends_at timestamptz not null,
  grace_ends_at timestamptz not null,
  cancelled_at timestamptz,
  updated_at timestamptz not null default now(),
  foreign key(tenant_id,contract_id) references saas_control.contracts(tenant_id,id) on delete restrict
);
create table saas_control.trial_claims (
  tenant_id uuid primary key references saas_control.tenant_lifecycle(tenant_id) on delete restrict,
  original_contract_id uuid not null references saas_control.contracts(id) on delete restrict,
  claimed_at timestamptz not null default now(),
  notification_state text not null default 'not_scheduled' check(notification_state in('not_scheduled','recorded_only'))
);
create table saas_control.trial_extensions (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references saas_control.tenant_lifecycle(tenant_id) on delete restrict,
  previous_end timestamptz not null,
  new_end timestamptz not null check(new_end>previous_end),
  reason text not null check(length(btrim(reason)) between 8 and 500),
  actor_id bigint not null references public.admin_users(id) on delete restrict,
  created_at timestamptz not null default now()
);

create table saas_control.invoices (
  id uuid primary key default gen_random_uuid(),
  number text not null unique,
  tenant_id uuid not null references saas_control.tenant_lifecycle(tenant_id) on delete restrict,
  contract_id uuid not null,
  period_key text not null check(period_key ~ '^[a-zA-Z0-9_-]{1,60}$'),
  period_start timestamptz not null,
  period_end timestamptz not null check(period_end>period_start),
  amount_minor bigint not null check(amount_minor between 0 and 1000000000000),
  tax_minor bigint not null check(tax_minor between 0 and 1000000000000),
  total_minor bigint not null check(total_minor=amount_minor+tax_minor and total_minor<=2000000000000),
  currency text not null check(currency='INR'),
  snapshot jsonb not null,
  created_by bigint not null references public.admin_users(id) on delete restrict,
  created_at timestamptz not null default now(),
  unique(tenant_id,contract_id,period_key),
  unique(tenant_id,id),
  foreign key(tenant_id,contract_id) references saas_control.contracts(tenant_id,id) on delete restrict
);
create table saas_control.credits (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  invoice_id uuid not null,
  amount_minor bigint not null check(amount_minor between 1 and 2000000000000),
  reason text not null check(length(btrim(reason)) between 8 and 500),
  created_by bigint not null references public.admin_users(id) on delete restrict,
  created_at timestamptz not null default now(),
  foreign key(tenant_id,invoice_id) references saas_control.invoices(tenant_id,id) on delete restrict
);
create table saas_control.payment_evidence (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  invoice_id uuid not null,
  provider text not null check(provider='mock'),
  mode text not null check(mode='test'),
  payment_id text not null check(payment_id ~ '^mock_[a-zA-Z0-9_-]{1,100}$'),
  event_id text not null check(event_id ~ '^mock_[a-zA-Z0-9_-]{1,100}$'),
  amount_minor bigint not null check(amount_minor between 0 and 2000000000000),
  currency text not null check(currency='INR'),
  status text not null check(status in('captured','failed')),
  evidence_digest text not null check(evidence_digest ~ '^[a-f0-9]{64}$'),
  created_at timestamptz not null default now(),
  unique(provider,mode,payment_id,status),
  unique(provider,mode,event_id),
  foreign key(tenant_id,invoice_id) references saas_control.invoices(tenant_id,id) on delete restrict
);
create unique index task8_invoice_single_capture on saas_control.payment_evidence(invoice_id) where status='captured';

create table saas_control.domains (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  property_id bigint not null,
  hostname text not null unique check(hostname=lower(hostname) and length(hostname)<=253),
  kind text not null check(kind in('custom','platform')),
  state text not null default 'claimed' check(state in('claimed','simulated','revoked')),
  challenge_digest text not null,
  evidence_digest text,
  verified_at timestamptz,
  tls_ready boolean not null default false check(not tls_ready),
  created_at timestamptz not null default now(),
  foreign key(tenant_id,property_id) references public.hotels(tenant_id,id) on delete restrict
);
create table saas_control.support_grants (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  property_id bigint not null,
  admin_user_id bigint not null references public.admin_users(id) on delete restrict,
  capabilities jsonb not null check(jsonb_typeof(capabilities)='array'),
  reason text not null check(length(btrim(reason)) between 8 and 500),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  metadata_only boolean not null default true check(metadata_only),
  approved_by bigint not null references public.admin_users(id) on delete restrict,
  created_at timestamptz not null default now(),
  foreign key(tenant_id,property_id) references public.hotels(tenant_id,id) on delete restrict
);
create table saas_control.audit_events (
  id bigint generated always as identity primary key,
  actor_id bigint not null references public.admin_users(id) on delete restrict,
  tenant_id uuid references public.tenants(id) on delete restrict,
  operation text not null,
  before_evidence jsonb not null default '{}'::jsonb,
  after_evidence jsonb not null default '{}'::jsonb,
  request_digest text not null,
  created_at timestamptz not null default now()
);
create index task8_audit_scope on saas_control.audit_events(tenant_id,id desc);
create table saas_control.idempotency (
  actor_id bigint not null references public.admin_users(id) on delete restrict,
  key text not null check(key ~ '^[a-zA-Z0-9_.:-]{8,120}$'),
  operation text not null,
  request_digest text not null,
  response jsonb not null,
  created_at timestamptz not null default now(),
  primary key(actor_id,key)
);
create table saas_control.stepup_proofs (
  token_digest text primary key,
  session_id uuid not null references public.auth_sessions(id) on delete restrict,
  session_version bigint not null,
  actor_id bigint not null references public.admin_users(id) on delete restrict,
  operation text not null,
  payload_digest text not null,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);

-- The only role with table access cannot log in and has no usable membership.
-- Runtime users receive RPC execution only, never private table CRUD.
do $ownership$
declare r record;
begin
  for r in select tablename from pg_catalog.pg_tables where schemaname='saas_control' loop
    execute format('alter table saas_control.%I enable row level security',r.tablename);
    execute format('alter table saas_control.%I force row level security',r.tablename);
    execute format('revoke all on saas_control.%I from public, anon, authenticated, service_role, app_tenant_runtime',r.tablename);
    execute format('create policy task8_owner_only on saas_control.%I to saas_control_owner using (true) with check (true)',r.tablename);
  end loop;
end
$ownership$;
revoke all on all sequences in schema saas_control from public, anon, authenticated, service_role, app_tenant_runtime;

-- Explicit, additive source-bound rights on existing tables. No existing policy
-- is replaced. Scope settings are written only after authoritative resolution.
grant usage on schema public to saas_control_owner;
grant select(id,principal_type,admin_user_id,staff_access_id,tenant_id,property_id,version,revoked_at,refresh_expires_at,latest_access_expires_at)
  on public.auth_sessions to saas_control_owner;
create policy task8_session_lookup on public.auth_sessions for select to saas_control_owner
  using(id=nullif(current_setting('saas.session_id',true),'')::uuid);
grant select(id,is_active) on public.admin_users to saas_control_owner;
create policy task8_admin_identity on public.admin_users for select to saas_control_owner using(true);
grant select(id,tenant_key,display_name,status), insert(id,tenant_key,display_name,status) on public.tenants to saas_control_owner;
create policy task8_tenant_metadata on public.tenants for select to saas_control_owner using(true);
create policy task8_tenant_insert on public.tenants for insert to saas_control_owner
  with check(id=nullif(current_setting('saas.tenant_id',true),'')::uuid and status='active');
grant select(id,tenant_id,slug,name,is_active,primary_domain,subdomain),insert(tenant_id,slug,name,is_active)
  on public.hotels to saas_control_owner;
create policy task8_hotel_metadata on public.hotels for select to saas_control_owner using(true);
create policy task8_hotel_inactive_insert on public.hotels for insert to saas_control_owner
  with check(tenant_id=nullif(current_setting('saas.tenant_id',true),'')::uuid and is_active=false);
grant select(id,tenant_id,property_id,hotel_slug,role,is_active),
  insert(tenant_id,property_id,hotel_slug,display_name,role,kds_role,pin_hash,is_active)
  on public.hotel_staff_access to saas_control_owner;
create policy task8_owner_lookup on public.hotel_staff_access for select to saas_control_owner
  using(tenant_id=nullif(current_setting('saas.tenant_id',true),'')::uuid);
create policy task8_owner_insert on public.hotel_staff_access for insert to saas_control_owner
  with check(tenant_id=nullif(current_setting('saas.tenant_id',true),'')::uuid and role='owner' and is_active=true);
do $sequences$
declare s text; t text;
begin
  foreach t in array array['hotels','hotel_staff_access'] loop
    s:=pg_catalog.pg_get_serial_sequence('public.'||t,'id');
    if s is not null then execute format('grant usage on sequence %s to saas_control_owner',s); end if;
  end loop;
end
$sequences$;

-- Configuration writes are insert-only and limited to an existing Task 8 draft
-- whose canonical hotel is inactive. Historical rows cannot be edited/deleted.
grant select(tenant_id,property_id,hotel_slug,hotel_name,location),insert(tenant_id,property_id,hotel_slug,hotel_name,location)
  on public.hotel_profiles to saas_control_owner;
grant select(tenant_id,property_id,hotel_slug,enable_food_module,enable_room_module),
  insert(tenant_id,property_id,hotel_slug,enable_food_module,enable_room_module,enable_food_ordering,enable_room_booking,enable_room_service,enable_food_reports,enable_room_reports,enable_combined_reports,enable_combined_billing)
  on public.hotel_feature_settings to saas_control_owner;
grant select(tenant_id,property_id,hotel_slug,room_number,title,capacity,base_price,room_type_id),
  insert(tenant_id,property_id,hotel_slug,room_number,title,capacity,base_price,is_active,room_type_id)
  on public.rooms to saas_control_owner;
grant select(id,tenant_id,property_id,hotel_slug,name),insert(tenant_id,property_id,hotel_slug,name,base_price,is_active)
  on public.room_types to saas_control_owner;
grant select(tenant_id,property_id,hotel_slug,item_id,name,category,price),
  insert(tenant_id,property_id,hotel_slug,item_id,name,category,price,is_available,is_archived)
  on public.menu_items to saas_control_owner;
grant select(tenant_id,property_id,hotel_slug,category_key),
  insert(tenant_id,property_id,hotel_slug,category_key,name,slug,is_active,is_published,staff_enabled,website_enabled,qr_enabled)
  on public.menu_categories to saas_control_owner;
grant select(tenant_id,property_id,hotel_slug),
  insert(tenant_id,property_id,hotel_slug,customer_ordering_enabled,staff_ordering_enabled,whatsapp_ordering_enabled,cash_on_delivery_enabled,manual_upi_payment_enabled,secure_online_payment_enabled,enforce_table_master)
  on public.hotel_ordering_settings to saas_control_owner;
grant select(tenant_id,property_id,hotel_slug),
  insert(tenant_id,property_id,hotel_slug,email_enabled,notify_on_new_order,notify_on_new_reservation,notify_on_new_inquiry)
  on public.hotel_notification_settings to saas_control_owner;
do $setup_policies$
declare t text; seq text;
begin
  foreach t in array array['hotel_profiles','hotel_feature_settings','rooms','room_types','menu_items','menu_categories','hotel_ordering_settings','hotel_notification_settings'] loop
    execute format('create policy task8_setup_read on public.%I for select to saas_control_owner using(tenant_id=nullif(current_setting(''saas.tenant_id'',true),'''')::uuid)',t);
    execute format('create policy task8_setup_insert on public.%I for insert to saas_control_owner with check(tenant_id=nullif(current_setting(''saas.tenant_id'',true),'''')::uuid and exists(select 1 from public.hotels h join saas_control.tenant_lifecycle l on l.tenant_id=h.tenant_id and l.property_id=h.id where h.id=%I.property_id and h.tenant_id=%I.tenant_id and h.is_active=false and l.state in(''draft'',''configuring'',''blocked'')))',t,t,t);
    if exists(select 1 from pg_catalog.pg_attribute where attrelid=to_regclass('public.'||t) and attname='id' and not attisdropped) then
      seq:=pg_catalog.pg_get_serial_sequence('public.'||t,'id');
      if seq is not null then execute format('grant usage on sequence %s to saas_control_owner',seq); end if;
    end if;
  end loop;
end
$setup_policies$;

create function saas_control.fail(code text) returns void language plpgsql
set search_path=pg_catalog,saas_control as $$ begin raise exception using message=code,errcode='P0001'; end $$;

create function saas_control.shape(value jsonb, required text[], optional text[] default array[]::text[]) returns void
language plpgsql set search_path=pg_catalog,saas_control as $$
begin
  if value is null or jsonb_typeof(value)<>'object' or octet_length(value::text)>20000 then perform saas_control.fail('TASK8_INVALID_PAYLOAD'); end if;
  if exists(select 1 from unnest(required) k where not value ? k)
    or exists(select 1 from jsonb_object_keys(value) k where not k=any(required||optional)) then perform saas_control.fail('TASK8_INVALID_FIELDS'); end if;
end $$;

create function saas_control.digest(value jsonb) returns text language sql immutable
set search_path=pg_catalog as $$ select encode(sha256(convert_to(value::text,'UTF8')),'hex') $$;

create function saas_control.sensitive(operation text) returns boolean language sql immutable
set search_path=pg_catalog as $$ select operation=any(array['lifecycle.transition','owner.assign','owner.register','plans.create','plans.retire','subscriptions.assign','subscriptions.change','subscriptions.cancel','trials.extend','invoices.credit','payments.record','domains.verify','support.grant','support.revoke']) $$;

create function saas_control.authorize(session_uuid uuid, session_version bigint, operation text, tenant_uuid uuid default null) returns bigint
language plpgsql set search_path=pg_catalog,saas_control as $$
declare actor bigint;
begin
  if not exists(select 1 from saas_control.runtime_config where singleton and enabled) then perform saas_control.fail('TASK8_DISABLED'); end if;
  perform set_config('saas.session_id',session_uuid::text,true);
  select s.admin_user_id into actor from public.auth_sessions s join public.admin_users a on a.id=s.admin_user_id
    where s.id=session_uuid and s.version=session_version and s.principal_type='platform_admin'
    and s.revoked_at is null and s.refresh_expires_at>clock_timestamp() and s.latest_access_expires_at>clock_timestamp()
    and a.is_active is true;
  if actor is null then perform saas_control.fail('TASK8_SESSION_INVALID'); end if;
  if not exists(select 1 from saas_control.admin_grants g where g.admin_user_id=actor
    and g.action in(operation,'*') and (g.tenant_id is null or g.tenant_id=tenant_uuid)
    and g.revoked_at is null and (g.expires_at is null or g.expires_at>clock_timestamp())) then perform saas_control.fail('TASK8_GRANT_REQUIRED'); end if;
  perform set_config('saas.tenant_id',coalesce(tenant_uuid::text,''),true);
  return actor;
end $$;

create function saas_control.consume_stepup(session_uuid uuid, session_version bigint, operation text, payload jsonb, token text) returns void
language plpgsql set search_path=pg_catalog,saas_control as $$
begin
  if token is null or length(token)<>64 then perform saas_control.fail('TASK8_STEPUP_REQUIRED'); end if;
  update saas_control.stepup_proofs p set consumed_at=clock_timestamp()
    where p.token_digest=encode(sha256(convert_to(token,'UTF8')),'hex') and p.session_id=session_uuid
    and p.session_version=$2 and p.operation=$3 and p.payload_digest=saas_control.digest($4)
    and p.consumed_at is null and p.expires_at>clock_timestamp();
  if not found then perform saas_control.fail('TASK8_STEPUP_INVALID'); end if;
end $$;

create function saas_control.issue_stepup(session_uuid uuid, session_version bigint, operation text, payload jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog,saas_control as $$
declare actor bigint; token text; expiry timestamptz; tid uuid;
begin
  perform saas_control.shape(payload,array[]::text[],array(select jsonb_object_keys(payload)));
  if not saas_control.sensitive(operation) then perform saas_control.fail('TASK8_STEPUP_OPERATION_INVALID'); end if;
  tid:=nullif(payload->>'tenantId','')::uuid;
  actor:=saas_control.authorize(session_uuid,session_version,operation,tid);
  -- Restricted server calls this only after bcrypt checks the SAME current admin.
  -- Never grant direct public/API access or treat this RPC as credential checking.
  token:=encode(sha256(convert_to(gen_random_uuid()::text||gen_random_uuid()::text,'UTF8')),'hex');
  expiry:=clock_timestamp()+interval '5 minutes';
  insert into saas_control.stepup_proofs(token_digest,session_id,session_version,actor_id,operation,payload_digest,expires_at)
    values(encode(sha256(convert_to(token,'UTF8')),'hex'),session_uuid,session_version,actor,operation,saas_control.digest(payload),expiry);
  return jsonb_build_object('token',token,'expiresAt',expiry);
end $$;

create function saas_control.immutable_record() returns trigger language plpgsql
set search_path=pg_catalog,saas_control as $$ begin perform saas_control.fail('TASK8_IMMUTABLE_HISTORY'); return null; end $$;
create trigger task8_contract_immutable before update or delete on saas_control.contracts for each row execute function saas_control.immutable_record();
create trigger task8_invoice_immutable before update or delete on saas_control.invoices for each row execute function saas_control.immutable_record();
create trigger task8_credit_immutable before update or delete on saas_control.credits for each row execute function saas_control.immutable_record();
create trigger task8_payment_immutable before update or delete on saas_control.payment_evidence for each row execute function saas_control.immutable_record();
create trigger task8_audit_immutable before update or delete on saas_control.audit_events for each row execute function saas_control.immutable_record();
create trigger task8_trial_history_immutable before update or delete on saas_control.trial_extensions for each row execute function saas_control.immutable_record();
create trigger task8_trial_claim_immutable before update or delete on saas_control.trial_claims for each row execute function saas_control.immutable_record();
create trigger task8_idempotency_immutable before update or delete on saas_control.idempotency for each row execute function saas_control.immutable_record();
create function saas_control.immutable_plan() returns trigger language plpgsql
set search_path=pg_catalog,saas_control as $$
begin
  if tg_op='DELETE' or (to_jsonb(new)-'retired_at') is distinct from (to_jsonb(old)-'retired_at')
    or (old.retired_at is not null and new.retired_at is distinct from old.retired_at) then perform saas_control.fail('TASK8_IMMUTABLE_PLAN'); end if;
  return new;
end $$;
create trigger task8_plan_immutable before update or delete on saas_control.plan_versions for each row execute function saas_control.immutable_plan();

create function saas_control.plan_projection(p saas_control.plan_versions) returns jsonb language sql stable
set search_path=pg_catalog,saas_control as $$ select jsonb_build_object('planVersionId',p.id,'code',p.code,'version',p.version,'name',p.name,'amountMinor',p.amount_minor,'currency',p.currency,'interval',p.billing_interval,'trialDays',p.trial_days,'graceDays',p.grace_days,'taxBps',p.tax_bps,'taxReviewed',p.tax_reviewed,'capabilities',p.capabilities,'limits',p.limits,'retiredAt',p.retired_at) $$;

create function saas_control.subscription_projection(tid uuid) returns jsonb language sql stable
set search_path=pg_catalog,saas_control as $$
  select jsonb_build_object('tenantId',s.tenant_id,'contractId',s.contract_id,'status',
    case when s.status in('cancelled','suspended','pending_payment') then s.status
      when clock_timestamp()<s.period_ends_at then s.status
      when clock_timestamp()<s.grace_ends_at then 'grace' else 'expired' end,
    'recordedStatus',s.status,'trialEndsAt',s.trial_ends_at,'periodEndsAt',s.period_ends_at,'graceEndsAt',s.grace_ends_at,
    'contract',c.snapshot,'providerMode','mock_test','productionBillingEnabled',false)
  from saas_control.subscriptions s join saas_control.contracts c on c.id=s.contract_id where s.tenant_id=tid
$$;

create function saas_control.tenant_projection(l saas_control.tenant_lifecycle) returns jsonb language sql stable
set search_path=pg_catalog,saas_control as $$
select jsonb_build_object('tenantId',l.tenant_id,'tenantKey',t.tenant_key,'displayName',t.display_name,'businessType',l.business_type,
  'managed',true,'state',l.state,'revision',l.revision,'propertyId',l.property_id::text,'propertySlug',h.slug,'propertyName',h.name,
  'isPubliclyActive',h.is_active,'subscriptionStatus',saas_control.subscription_projection(l.tenant_id)->>'status','updatedAt',l.updated_at)
from public.tenants t join public.hotels h on h.tenant_id=t.id and h.id=l.property_id where t.id=l.tenant_id
$$;

-- Meter real current resources with aggregate reads; no request-per-event writes.
create function saas_control.usage(tid uuid) returns jsonb language plpgsql stable
set search_path=pg_catalog,saas_control as $$
declare counts jsonb; r record; n bigint;
begin
  perform set_config('saas.tenant_id',tid::text,true);
  counts:=jsonb_build_object('properties',(select count(*) from public.hotels where tenant_id=tid),
    'staff',(select count(*) from public.hotel_staff_access where tenant_id=tid and is_active));
  for r in select * from (values('rooms','rooms'),('menuItems','menu_items'),('tables','restaurant_tables')) v(label,relation) loop
    if to_regclass('public.'||r.relation) is not null then
      execute format('select count(*) from public.%I where tenant_id=$1',r.relation) into n using tid;
      counts:=counts||jsonb_build_object(r.label,n);
    else counts:=counts||jsonb_build_object(r.label,null); end if;
  end loop;
  return counts||jsonb_build_object('outlets',case when exists(select 1 from saas_control.tenant_lifecycle where tenant_id=tid and business_type<>'hotel') then 1 else 0 end,
    'outletMeaning','property_restaurant_configuration','measuredAt',clock_timestamp());
end $$;

do $usage_policy$
declare t text;
begin
  foreach t in array array['rooms','menu_items','restaurant_tables'] loop
    if to_regclass('public.'||t) is not null then
      execute format('grant select(tenant_id) on public.%I to saas_control_owner',t);
      execute format('create policy task8_usage_count on public.%I for select to saas_control_owner using(tenant_id=nullif(current_setting(''saas.tenant_id'',true),'''')::uuid)',t);
    end if;
  end loop;
end
$usage_policy$;

create function saas_control.readiness(tid uuid) returns jsonb language plpgsql stable
set search_path=pg_catalog,saas_control as $$
declare l saas_control.tenant_lifecycle; required text[]; missing text[]; counts jsonb; owner_ok boolean; configured boolean;
begin
  select * into l from saas_control.tenant_lifecycle where tenant_id=tid;
  if not found then perform saas_control.fail('TASK8_TENANT_NOT_FOUND'); end if;
  perform set_config('saas.tenant_id',tid::text,true);
  required:=array['business','plan','property','tax','staff','payments','notifications','domain','preview'];
  if l.business_type<>'restaurant' then required:=required||array['rooms']; end if;
  if l.business_type<>'hotel' then required:=required||array['outlets','menu']; end if;
  select coalesce(array_agg(k),array[]::text[]) into missing from unnest(required) k
    where not exists(select 1 from saas_control.onboarding_steps s where s.tenant_id=tid and s.step=k);
  select exists(select 1 from public.hotel_staff_access where tenant_id=tid and property_id=l.property_id and role='owner' and is_active) into owner_ok;
  counts:=saas_control.usage(tid);
  configured:=cardinality(missing)=0 and owner_ok and saas_control.subscription_projection(tid) is not null;
  return jsonb_build_object('tenantId',tid,'missingSteps',to_jsonb(missing),'ownerAssigned',owner_ok,'usage',counts,
    'draftConfigurationReady',configured,'configurationReady',configured and (l.business_type='restaurant' or coalesce((counts->>'rooms')::bigint,0)>0)
      and (l.business_type='hotel' or coalesce((counts->>'menuItems')::bigint,0)>0),
    'simulationOnly',true,'productionActivationApproved',false,'publicGoLiveEnabled',false,
    'platformGates',jsonb_build_array('TASK1_RECOVERY_NOT_VERIFIED','TASK5_PROVIDER_ACCEPTANCE_REQUIRED','TASK7_RUNTIME_AND_RECOVERY_NOT_VERIFIED','DOMAIN_DNS_TLS_NOT_VERIFIED','STORAGE_PERMISSIONS_NOT_VERIFIED'),
    'message','Draft validation cannot approve production activation; existing resource setup and independent platform/provider gates remain required.');
end $$;

create function saas_control.validate_step(kind text, step text, value jsonb) returns void language plpgsql
set search_path=pg_catalog,saas_control as $$
declare k text; allowed text[];
begin
  allowed:=case step
    when 'business' then array['legalName','businessType'] when 'plan' then array['planVersionId','mode']
    when 'property' then array['name','address','city','country'] when 'outlets' then array['name','enabled']
    when 'rooms' then array['roomCount','capacity','rooms'] when 'menu' then array['itemCount','reviewed','items']
    when 'tax' then array['reviewed','paymentMode'] when 'staff' then array['rolesReviewed']
    when 'payments' then array['mode','reviewed'] when 'notifications' then array['reviewed','sendersOff']
    when 'domain' then array['mode','hostname'] when 'preview' then array['reviewed'] else null end;
  if allowed is null then perform saas_control.fail('TASK8_STEP_INVALID'); end if;
  if (kind='restaurant' and step='rooms') or (kind='hotel' and step in('outlets','menu')) then perform saas_control.fail('TASK8_STEP_NOT_APPLICABLE'); end if;
  perform saas_control.shape(value,allowed);
  if step='business' and (value->>'businessType' is distinct from kind or length(btrim(value->>'legalName')) not between 2 and 150) then perform saas_control.fail('TASK8_BUSINESS_INVALID'); end if;
  if step='plan' and (value->>'mode' not in('trial','paid','complimentary') or (value->>'planVersionId')::uuid is null) then perform saas_control.fail('TASK8_PLAN_INVALID'); end if;
  if step='property' and (length(btrim(value->>'name')) not between 2 and 150 or length(btrim(value->>'address')) not between 3 and 300
    or length(btrim(value->>'city')) not between 2 and 100 or value->>'country'<>'IN') then perform saas_control.fail('TASK8_PROPERTY_INVALID'); end if;
  if step='outlets' and (length(btrim(value->>'name')) not between 2 and 120 or value->'enabled'<>'true'::jsonb) then perform saas_control.fail('TASK8_OUTLET_INVALID'); end if;
  if step='rooms' and ((value->>'roomCount')!~'^[1-9][0-9]{0,4}$' or (value->>'capacity')!~'^[1-9][0-9]{0,4}$') then perform saas_control.fail('TASK8_ROOM_SETUP_INVALID'); end if;
  if step='menu' and ((value->>'itemCount')!~'^[1-9][0-9]{0,4}$' or value->'reviewed'<>'true'::jsonb) then perform saas_control.fail('TASK8_MENU_SETUP_INVALID'); end if;
  if step='rooms' and (jsonb_typeof(value->'rooms')<>'array' or jsonb_array_length(value->'rooms') not between 1 and 100
    or jsonb_array_length(value->'rooms')<>(value->>'roomCount')::integer) then perform saas_control.fail('TASK8_EXPLICIT_ROOMS_REQUIRED'); end if;
  if step='menu' and (jsonb_typeof(value->'items')<>'array' or jsonb_array_length(value->'items') not between 1 and 100
    or jsonb_array_length(value->'items')<>(value->>'itemCount')::integer) then perform saas_control.fail('TASK8_EXPLICIT_MENU_REQUIRED'); end if;
  if step='tax' and (value->'reviewed'<>'true'::jsonb or value->>'paymentMode' not in('offline','cod','byog_test')) then perform saas_control.fail('TASK8_TAX_REVIEW_REQUIRED'); end if;
  if step='staff' and value->'rolesReviewed'<>'true'::jsonb then perform saas_control.fail('TASK8_STAFF_REVIEW_REQUIRED'); end if;
  if step='payments' and (value->'reviewed'<>'true'::jsonb or value->>'mode' not in('offline','cod','byog_test')) then perform saas_control.fail('TASK8_PAYMENT_MODE_INVALID'); end if;
  if step='notifications' and (value->'reviewed'<>'true'::jsonb or value->'sendersOff'<>'true'::jsonb) then perform saas_control.fail('TASK8_SENDERS_MUST_REMAIN_OFF'); end if;
  if step='domain' and (value->>'mode' not in('slug','preview','custom') or length(value->>'hostname')>253) then perform saas_control.fail('TASK8_DOMAIN_SETUP_INVALID'); end if;
  if step='preview' and value->'reviewed'<>'true'::jsonb then perform saas_control.fail('TASK8_PREVIEW_REQUIRED'); end if;
  if exists(select 1 from jsonb_each(value) e where e.value='null'::jsonb or jsonb_typeof(e.value)='object'
    or (jsonb_typeof(e.value)='array' and not ((step='rooms' and e.key='rooms') or (step='menu' and e.key='items')))) then perform saas_control.fail('TASK8_STEP_VALUE_INVALID'); end if;
end $$;

-- Draft edits are confined to newly managed inactive properties with no guest
-- operations. Only ownership columns are readable on these operational tables.
do $draft_edit_rights$
declare tab text;
begin
  foreach tab in array array['orders','room_bookings','guest_stays'] loop
    if to_regclass('public.'||tab) is not null then
      execute format('grant select(tenant_id,property_id) on public.%I to saas_control_owner',tab);
      execute format('create policy task8_draft_activity_probe on public.%I for select to saas_control_owner using(tenant_id=nullif(current_setting(''saas.tenant_id'',true),'''')::uuid)',tab);
    end if;
  end loop;
  foreach tab in array array['hotels','hotel_profiles','rooms','menu_items','hotel_ordering_settings'] loop
    execute format('create policy task8_draft_config_update on public.%I for update to saas_control_owner using(tenant_id=nullif(current_setting(''saas.tenant_id'',true),'''')::uuid) with check(tenant_id=nullif(current_setting(''saas.tenant_id'',true),'''')::uuid)',tab);
  end loop;
end
$draft_edit_rights$;

-- The unchanged invoker room financial guard needs these metadata columns even
-- on an empty draft. Existing canonical policy scopes this nonlogin owner;
-- callers receive neither direct booking access nor any booking-row projection.
grant select(hotel_slug,room_id,booking_status,check_out_date) on public.room_bookings to saas_control_owner;
grant update(name) on public.hotels to saas_control_owner;
grant update(hotel_name,location) on public.hotel_profiles to saas_control_owner;
grant update(title,capacity,base_price,room_type_id) on public.rooms to saas_control_owner;
grant update(name,category,price) on public.menu_items to saas_control_owner;
grant update(cash_on_delivery_enabled) on public.hotel_ordering_settings to saas_control_owner;

create function saas_control.assert_unused_draft(tid uuid,pid bigint) returns void language plpgsql
set search_path=pg_catalog,saas_control as $$
declare tab text; used boolean;
begin
  if not exists(select 1 from public.hotels h join saas_control.tenant_lifecycle l on l.tenant_id=h.tenant_id and l.property_id=h.id
    where h.tenant_id=tid and h.id=pid and not h.is_active and l.state in('draft','configuring','blocked')) then perform saas_control.fail('TASK8_INACTIVE_DRAFT_REQUIRED'); end if;
  foreach tab in array array['orders','room_bookings','guest_stays'] loop
    if to_regclass('public.'||tab) is null then perform saas_control.fail('TASK8_DRAFT_ACTIVITY_NOT_VERIFIED'); end if;
    execute format('select exists(select 1 from public.%I where tenant_id=$1 and property_id=$2)',tab) into used using tid,pid;
    if used then perform saas_control.fail('TASK8_OPERATIONAL_HISTORY_PRESENT'); end if;
  end loop;
end $$;

create function saas_control.realize_step(tid uuid, pid bigint, step text, value jsonb) returns void language plpgsql
set search_path=pg_catalog,saas_control as $$
declare slug text; kind text; row jsonb; cap bigint; total bigint; lim bigint; existing jsonb; type_id bigint;
begin
  select h.slug,l.business_type into slug,kind from public.hotels h join saas_control.tenant_lifecycle l on l.tenant_id=h.tenant_id and l.property_id=h.id
    where h.tenant_id=tid and h.id=pid and not h.is_active and l.state in('draft','configuring','blocked');
  if slug is null then perform saas_control.fail('TASK8_INACTIVE_DRAFT_REQUIRED'); end if;
  if step='property' then
    if not exists(select 1 from public.hotel_profiles where tenant_id=tid and property_id=pid) then
      insert into public.hotel_profiles(tenant_id,property_id,hotel_slug,hotel_name,location)
        values(tid,pid,slug,value->>'name',jsonb_build_object('address',value->>'address','city',value->>'city','country',value->>'country'));
    elsif not exists(select 1 from public.hotel_profiles where tenant_id=tid and property_id=pid and hotel_name=value->>'name'
      and location @> jsonb_build_object('address',value->>'address','city',value->>'city','country',value->>'country')) then
      perform saas_control.assert_unused_draft(tid,pid);
      update public.hotel_profiles set hotel_name=value->>'name',location=coalesce(location,'{}')||jsonb_build_object('address',value->>'address','city',value->>'city','country',value->>'country') where tenant_id=tid and property_id=pid;
    end if;
    if exists(select 1 from public.hotels where tenant_id=tid and id=pid and name is distinct from value->>'name') then
      perform saas_control.assert_unused_draft(tid,pid);
      update public.hotels set name=value->>'name' where tenant_id=tid and id=pid;
    end if;
    if not exists(select 1 from public.hotel_feature_settings where tenant_id=tid and property_id=pid) then
      insert into public.hotel_feature_settings(tenant_id,property_id,hotel_slug,enable_food_module,enable_room_module,enable_food_ordering,enable_room_booking,
        enable_room_service,enable_food_reports,enable_room_reports,enable_combined_reports,enable_combined_billing)
        values(tid,pid,slug,kind<>'hotel',kind<>'restaurant',false,false,false,false,false,false,false);
    end if;
  elsif step='rooms' then
    select (c.snapshot#>>'{limits,rooms}')::bigint into lim from saas_control.subscriptions s join saas_control.contracts c on c.id=s.contract_id where s.tenant_id=tid;
    if not exists(select 1 from public.hotel_profiles where tenant_id=tid and property_id=pid) then perform saas_control.fail('TASK8_PROPERTY_SETUP_REQUIRED'); end if;
    for row in select * from jsonb_array_elements(value->'rooms') loop
      perform saas_control.shape(row,array['roomNumber','title','capacity','basePriceMinor','roomTypeName']);
      if length(btrim(row->>'roomNumber')) not between 1 and 40 or length(btrim(row->>'title')) not between 2 and 120
        or length(btrim(row->>'roomTypeName')) not between 2 and 80
        or (row->>'capacity')!~'^[1-9][0-9]{0,2}$' or (row->>'capacity')::bigint>100
        or (row->>'basePriceMinor')!~'^[0-9]{1,10}$' then perform saas_control.fail('TASK8_ROOM_RECORD_INVALID'); end if;
      if exists(select 1 from public.rooms where tenant_id=tid and property_id=pid and room_number=row->>'roomNumber') then
        if not exists(select 1 from public.rooms where tenant_id=tid and property_id=pid and room_number=row->>'roomNumber'
          and title=row->>'title' and capacity=(row->>'capacity')::integer and base_price=(row->>'basePriceMinor')::numeric/100
          and room_type_id in(select id from public.room_types where tenant_id=tid and property_id=pid and name=row->>'roomTypeName')) then
          perform saas_control.assert_unused_draft(tid,pid);
          select id into type_id from public.room_types where tenant_id=tid and property_id=pid and name=row->>'roomTypeName';
          if type_id is null then
            insert into public.room_types(tenant_id,property_id,hotel_slug,name,base_price,is_active) values(tid,pid,slug,row->>'roomTypeName',(row->>'basePriceMinor')::numeric/100,true) returning id into type_id;
          end if;
          update public.rooms set title=row->>'title',capacity=(row->>'capacity')::integer,base_price=(row->>'basePriceMinor')::numeric/100,room_type_id=type_id where tenant_id=tid and property_id=pid and room_number=row->>'roomNumber';
        end if;
      else
        select count(*) into total from public.rooms where tenant_id=tid;
        if lim is not null and total>=lim then perform saas_control.fail('TASK8_ROOM_LIMIT_REACHED'); end if;
        select id into type_id from public.room_types where tenant_id=tid and property_id=pid and name=row->>'roomTypeName';
        if type_id is null then
          insert into public.room_types(tenant_id,property_id,hotel_slug,name,base_price,is_active)
            values(tid,pid,slug,row->>'roomTypeName',(row->>'basePriceMinor')::numeric/100,true) returning id into type_id;
        end if;
        insert into public.rooms(tenant_id,property_id,hotel_slug,room_number,title,capacity,base_price,is_active,room_type_id)
          values(tid,pid,slug,row->>'roomNumber',row->>'title',(row->>'capacity')::integer,(row->>'basePriceMinor')::numeric/100,true,type_id);
      end if;
    end loop;
    if (select count(distinct x->>'roomNumber') from jsonb_array_elements(value->'rooms') x)<>jsonb_array_length(value->'rooms') then perform saas_control.fail('TASK8_DUPLICATE_ROOM_NUMBER'); end if;
  elsif step='menu' then
    if not exists(select 1 from public.hotel_profiles where tenant_id=tid and property_id=pid) then perform saas_control.fail('TASK8_PROPERTY_SETUP_REQUIRED'); end if;
    for row in select * from jsonb_array_elements(value->'items') loop
      perform saas_control.shape(row,array['itemId','name','category','priceMinor']);
      if (row->>'itemId')!~'^[a-z0-9][a-z0-9_-]{0,59}$' or length(btrim(row->>'name')) not between 2 and 120
        or (row->>'category')!~'^[a-z0-9][a-z0-9-]{0,59}$' or (row->>'priceMinor')!~'^[0-9]{1,10}$' then perform saas_control.fail('TASK8_MENU_RECORD_INVALID'); end if;
      if not exists(select 1 from public.menu_categories where tenant_id=tid and property_id=pid and category_key=row->>'category') then
        insert into public.menu_categories(tenant_id,property_id,hotel_slug,category_key,name,slug,is_active,is_published,staff_enabled,website_enabled,qr_enabled)
          values(tid,pid,slug,row->>'category',initcap(replace(row->>'category','-',' ')),row->>'category',true,false,true,false,false);
      end if;
      if exists(select 1 from public.menu_items where tenant_id=tid and property_id=pid and item_id=row->>'itemId') then
        if not exists(select 1 from public.menu_items where tenant_id=tid and property_id=pid and item_id=row->>'itemId'
          and name=row->>'name' and category=row->>'category' and price=(row->>'priceMinor')::numeric/100) then
          perform saas_control.assert_unused_draft(tid,pid);
          update public.menu_items set name=row->>'name',category=row->>'category',price=(row->>'priceMinor')::numeric/100 where tenant_id=tid and property_id=pid and item_id=row->>'itemId';
        end if;
      else
        insert into public.menu_items(tenant_id,property_id,hotel_slug,item_id,name,category,price,is_available,is_archived)
          values(tid,pid,slug,row->>'itemId',row->>'name',row->>'category',(row->>'priceMinor')::numeric/100,true,false);
      end if;
    end loop;
    if (select count(distinct x->>'itemId') from jsonb_array_elements(value->'items') x)<>jsonb_array_length(value->'items') then perform saas_control.fail('TASK8_DUPLICATE_MENU_ITEM'); end if;
  elsif step='payments' then
    if not exists(select 1 from public.hotel_ordering_settings where tenant_id=tid and property_id=pid) then
      insert into public.hotel_ordering_settings(tenant_id,property_id,hotel_slug,customer_ordering_enabled,staff_ordering_enabled,whatsapp_ordering_enabled,
        cash_on_delivery_enabled,manual_upi_payment_enabled,secure_online_payment_enabled,enforce_table_master)
        values(tid,pid,slug,false,false,false,value->>'mode'='cod',false,false,true);
    elsif exists(select 1 from public.hotel_ordering_settings where tenant_id=tid and property_id=pid and cash_on_delivery_enabled is distinct from (value->>'mode'='cod')) then
      perform saas_control.assert_unused_draft(tid,pid);
      update public.hotel_ordering_settings set cash_on_delivery_enabled=(value->>'mode'='cod') where tenant_id=tid and property_id=pid;
    end if;
  elsif step='notifications' then
    if not exists(select 1 from public.hotel_notification_settings where tenant_id=tid and property_id=pid) then
      insert into public.hotel_notification_settings(tenant_id,property_id,hotel_slug,email_enabled,notify_on_new_order,notify_on_new_reservation,notify_on_new_inquiry)
        values(tid,pid,slug,false,false,false,false);
    end if;
  end if;
end $$;

create function saas_control.execute(session_uuid uuid, session_version bigint, operation text, payload jsonb,
  idempotency_key text default null, stepup_token text default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog,saas_control as $$
declare actor bigint; tid uuid; pid bigint; digest text; result jsonb; before_data jsonb:='{}'; after_data jsonb:='{}';
  prior saas_control.idempotency; l saas_control.tenant_lifecycle; p saas_control.plan_versions; c saas_control.contracts;
  s saas_control.subscriptions; inv saas_control.invoices; payment saas_control.payment_evidence; dom saas_control.domains;
  new_id uuid; version_no integer; amount bigint; tax bigint; credits bigint; n bigint; ending timestamptz;
  old_ending timestamptz; hostname text; challenge text; target_state text; reason text; mode text;
  read_operation boolean; key text; value jsonb;
begin
  if operation is null or operation !~'^[a-z]+\.[a-z_]+$' and operation<>'overview' then perform saas_control.fail('TASK8_OPERATION_INVALID'); end if;
  if payload is null or jsonb_typeof(payload)<>'object' or octet_length(payload::text)>20000 then perform saas_control.fail('TASK8_INVALID_PAYLOAD'); end if;
  tid:=nullif(payload->>'tenantId','')::uuid;
  actor:=saas_control.authorize(session_uuid,session_version,operation,tid);
  digest:=saas_control.digest(payload);
  read_operation:=operation=any(array['overview','tenants.list','tenants.get','plans.list','readiness.get','usage.get','audit.list','legacy.check']);
  if not read_operation then
    if idempotency_key is null or idempotency_key !~'^[a-zA-Z0-9_.:-]{8,120}$' then perform saas_control.fail('TASK8_IDEMPOTENCY_REQUIRED'); end if;
    perform pg_advisory_xact_lock(hashtextextended(actor::text||':'||idempotency_key,0));
    select * into prior from saas_control.idempotency i where i.actor_id=actor and i.key=idempotency_key;
    if found then
      if prior.operation<>operation or prior.request_digest<>digest then perform saas_control.fail('TASK8_IDEMPOTENCY_CONFLICT'); end if;
      return prior.response||jsonb_build_object('replayed',true);
    end if;
    if saas_control.sensitive(operation) then perform saas_control.consume_stepup(session_uuid,session_version,operation,payload,stepup_token); end if;
  end if;
  if tid is not null then
    select * into l from saas_control.tenant_lifecycle where tenant_id=tid for update;
    if not found then
      if operation='tenants.get' and exists(select 1 from public.tenants where id=tid) then
        perform saas_control.shape(payload,array['tenantId']);
        return jsonb_build_object('tenant',(select jsonb_build_object('tenantId',t.id,'tenantKey',t.tenant_key,'displayName',t.display_name,
          'managed',false,'state','unmanaged','revision',null,'businessType',null) from public.tenants t where t.id=tid),
          'properties',(select coalesce(jsonb_agg(jsonb_build_object('propertyId',h.id::text,'slug',h.slug,'name',h.name,'isActive',h.is_active)),'[]'::jsonb) from public.hotels h where h.tenant_id=tid),
          'steps','[]'::jsonb,'subscription',null,'domains','[]'::jsonb,'invoices','[]'::jsonb,'supportGrants','[]'::jsonb,
          'readiness',jsonb_build_object('configurationReady',false,'productionActivationApproved',false,'publicGoLiveEnabled',false,
            'message','Existing tenant is not enrolled in the Task 8 lifecycle. Existing operations are preserved; migration or owner changes require separate authorization.'));
      end if;
      perform saas_control.fail('TASK8_TENANT_NOT_FOUND');
    end if;
    pid:=l.property_id;
    if not read_operation then before_data:=jsonb_build_object('state',l.state,'revision',l.revision); end if;
  end if;

  case operation
  when 'overview' then
    perform saas_control.shape(payload,array[]::text[]);
    select jsonb_build_object('tenantCount',(select count(*) from public.tenants),'managedTenantCount',count(*),'draftCount',count(*) filter(where state in('draft','configuring')),
      'reviewCount',count(*) filter(where state='ready_for_review'),'blockedCount',count(*) filter(where state='blocked'),
      'productionActivationEnabled',false,'providerMode','mock_test','notificationSendersEnabled',false) into result from saas_control.tenant_lifecycle;
  when 'tenants.list' then
    perform saas_control.shape(payload,array[]::text[],array['search','state']);
    if length(coalesce(payload->>'search',''))>120 then perform saas_control.fail('TASK8_SEARCH_INVALID'); end if;
    select jsonb_build_object('tenants',coalesce(jsonb_agg(v.item order by v.updated_at desc),'[]'::jsonb)) into result
    from(select saas_control.tenant_projection(x) item,x.updated_at from saas_control.tenant_lifecycle x
      join public.tenants t on t.id=x.tenant_id where (coalesce(payload->>'state','')='' or x.state=payload->>'state')
      and (coalesce(payload->>'search','')='' or position(lower(payload->>'search') in lower(t.tenant_key||' '||t.display_name))>0)
      union all
      select jsonb_build_object('tenantId',t.id,'tenantKey',t.tenant_key,'displayName',t.display_name,'managed',false,'state','unmanaged','revision',null,
        'businessType',null,'propertyId',null,'propertySlug',null,'propertyName',null,'subscriptionStatus',null,
        'propertyCount',(select count(*) from public.hotels h where h.tenant_id=t.id)) item,null::timestamptz updated_at
      from public.tenants t where not exists(select 1 from saas_control.tenant_lifecycle x where x.tenant_id=t.id)
      and (coalesce(payload->>'state','')='' or payload->>'state'='unmanaged')
      and (coalesce(payload->>'search','')='' or position(lower(payload->>'search') in lower(t.tenant_key||' '||t.display_name))>0)
      order by updated_at desc nulls last limit 200) v;
  when 'tenants.get' then
    perform saas_control.shape(payload,array['tenantId']);
    result:=jsonb_build_object('tenant',saas_control.tenant_projection(l),
      'properties',(select coalesce(jsonb_agg(jsonb_build_object('propertyId',h.id::text,'slug',h.slug,'name',h.name,'isActive',h.is_active)),'[]'::jsonb) from public.hotels h where h.tenant_id=tid),
      'steps',(select coalesce(jsonb_agg(jsonb_build_object('step',x.step,'values',x.values,'revision',x.revision,'updatedAt',x.updated_at)),'[]'::jsonb) from saas_control.onboarding_steps x where tenant_id=tid),
      'subscription',saas_control.subscription_projection(tid),'readiness',saas_control.readiness(tid),
      'domains',(select coalesce(jsonb_agg(jsonb_build_object('domainId',id,'hostname',d.hostname,'state',d.state,'tlsReady',false)),'[]'::jsonb) from saas_control.domains d where d.tenant_id=tid),
      'supportGrants',(select coalesce(jsonb_agg(jsonb_build_object('grantId',g.id,'adminUserId',g.admin_user_id::text,'propertyId',g.property_id::text,'capabilities',g.capabilities,'expiresAt',g.expires_at,'revokedAt',g.revoked_at,'metadataOnly',true)),'[]'::jsonb) from saas_control.support_grants g where g.tenant_id=tid),
      'invoices',(select coalesce(jsonb_agg(jsonb_build_object('invoiceId',i.id,'number',i.number,'amountMinor',i.amount_minor,'taxMinor',i.tax_minor,'totalMinor',i.total_minor,'currency',i.currency,'createdAt',i.created_at)),'[]'::jsonb) from saas_control.invoices i where i.tenant_id=tid));
  when 'tenants.create' then
    perform saas_control.shape(payload,array['tenantKey','displayName','businessType','property']);
    perform saas_control.shape(payload->'property',array['slug','name']);
    if (payload->>'tenantKey')!~'^[a-z0-9][a-z0-9-]{1,119}$' or length(btrim(payload->>'displayName')) not between 2 and 150
      or payload->>'businessType' not in('hotel','restaurant','hotel_restaurant')
      or (payload#>>'{property,slug}')!~'^[a-z0-9][a-z0-9-]{1,119}$'
      or length(btrim(payload#>>'{property,name}')) not between 2 and 150 then perform saas_control.fail('TASK8_TENANT_INVALID'); end if;
    new_id:=gen_random_uuid();
    perform set_config('saas.tenant_id',new_id::text,true);
    insert into public.tenants(id,tenant_key,display_name,status) values(new_id,payload->>'tenantKey',payload->>'displayName','active');
    insert into public.hotels(tenant_id,slug,name,is_active) values(new_id,payload#>>'{property,slug}',payload#>>'{property,name}',false) returning id into pid;
    insert into saas_control.tenant_lifecycle(tenant_id,property_id,business_type,created_by) values(new_id,pid,payload->>'businessType',actor);
    tid:=new_id;
    result:=jsonb_build_object('tenantId',tid,'propertyId',pid::text,'state','draft','revision',0,'publicGoLiveEnabled',false);
  when 'onboarding.save' then
    perform saas_control.shape(payload,array['tenantId','step','revision','values']);
    if l.state in('archived','suspended','approved_for_test') then perform saas_control.fail('TASK8_DRAFT_LOCKED'); end if;
    if l.revision is distinct from (payload->>'revision')::bigint then perform saas_control.fail('TASK8_REVISION_CONFLICT'); end if;
    perform saas_control.validate_step(l.business_type,payload->>'step',payload->'values');
    if payload->>'step'='plan' and not exists(select 1 from saas_control.plan_versions where id=(payload#>>'{values,planVersionId}')::uuid and retired_at is null) then perform saas_control.fail('TASK8_PLAN_NOT_FOUND'); end if;
    perform saas_control.realize_step(tid,pid,payload->>'step',payload->'values');
    insert into saas_control.onboarding_steps(tenant_id,step,values,revision) values(tid,payload->>'step',payload->'values',l.revision+1)
      on conflict(tenant_id,step) do update set values=excluded.values,revision=excluded.revision,updated_at=clock_timestamp();
    update saas_control.tenant_lifecycle set revision=revision+1,state='configuring',updated_at=clock_timestamp() where tenant_id=tid returning revision into n;
    result:=jsonb_build_object('tenantId',tid,'step',payload->>'step','revision',n,'state','configuring');
    after_data:=jsonb_build_object('step',payload->>'step','revision',n);
  when 'readiness.get' then
    perform saas_control.shape(payload,array['tenantId']); result:=saas_control.readiness(tid);
  when 'lifecycle.transition' then
    perform saas_control.shape(payload,array['tenantId','revision','state','reason']);
    target_state:=payload->>'state'; reason:=payload->>'reason';
    if target_state='active' then perform saas_control.fail('TASK8_PRODUCTION_ACTIVATION_FORBIDDEN'); end if;
    if length(btrim(reason)) not between 8 and 500 then perform saas_control.fail('TASK8_REASON_REQUIRED'); end if;
    if l.revision is distinct from (payload->>'revision')::bigint then perform saas_control.fail('TASK8_REVISION_CONFLICT'); end if;
    if l.state=target_state then result:=jsonb_build_object('tenantId',tid,'state',l.state,'revision',l.revision,'unchanged',true);
    else
      if not ((l.state='draft' and target_state in('configuring','blocked','archived'))
        or (l.state='configuring' and target_state in('ready_for_review','blocked','suspended','archived'))
        or (l.state='ready_for_review' and target_state in('configuring','approved_for_test','blocked','suspended','archived'))
        or (l.state='approved_for_test' and target_state in('configuring','suspended','archived','blocked'))
        or (l.state='blocked' and target_state in('configuring','archived'))
        or (l.state='suspended' and target_state in('configuring','approved_for_test','archived'))) then perform saas_control.fail('TASK8_TRANSITION_DENIED'); end if;
      if target_state in('ready_for_review','approved_for_test') and (saas_control.readiness(tid)->'configurationReady')<>'true'::jsonb then perform saas_control.fail('TASK8_READINESS_REQUIRED'); end if;
      update saas_control.tenant_lifecycle set state=target_state,revision=revision+1,updated_at=clock_timestamp() where tenant_id=tid returning revision into n;
      result:=jsonb_build_object('tenantId',tid,'state',target_state,'revision',n,'productionActivationApproved',false);
    end if;
    after_data:=result||jsonb_build_object('reason',reason);
  when 'owner.assign' then
    perform saas_control.shape(payload,array['tenantId','propertyId','ownerId','reason']);
    if pid is distinct from (payload->>'propertyId')::bigint or length(btrim(payload->>'reason')) not between 8 and 500 then perform saas_control.fail('TASK8_OWNER_SCOPE_INVALID'); end if;
    if not exists(select 1 from public.hotel_staff_access where id=(payload->>'ownerId')::bigint and tenant_id=tid and property_id=pid and role='owner' and is_active) then perform saas_control.fail('TASK8_OWNER_SCOPE_INVALID'); end if;
    result:=jsonb_build_object('tenantId',tid,'propertyId',pid::text,'ownerId',payload->>'ownerId','assigned',true);
  when 'plans.list' then
    perform saas_control.shape(payload,array[]::text[]);
    select jsonb_build_object('plans',coalesce(jsonb_agg(saas_control.plan_projection(x) order by code,version desc),'[]'::jsonb)) into result from saas_control.plan_versions x;
  when 'plans.create' then
    perform saas_control.shape(payload,array['code','name','amountMinor','currency','interval','trialDays','graceDays','taxBps','taxReviewed','capabilities','limits']);
    perform saas_control.shape(payload->'capabilities',array['pms','pos','qr_ordering','reporting','website']);
    perform saas_control.shape(payload->'limits',array['properties','rooms','outlets','staff']);
    if exists(select 1 from jsonb_each(payload->'capabilities') e where jsonb_typeof(e.value)<>'boolean') then perform saas_control.fail('TASK8_CAPABILITY_INVALID'); end if;
    if exists(select 1 from jsonb_each(payload->'limits') e where jsonb_typeof(e.value)<>'number' or e.value::text !~'^[0-9]{1,6}$')
      or (payload#>>'{limits,properties}')::bigint<1 or (payload#>>'{limits,staff}')::bigint<1 or (payload#>>'{limits,outlets}')::bigint>1 then perform saas_control.fail('TASK8_LIMIT_INVALID'); end if;
    if jsonb_typeof(payload->'amountMinor')<>'number' or (payload->>'amountMinor')!~'^[0-9]{1,13}$'
      or jsonb_typeof(payload->'taxReviewed')<>'boolean' then perform saas_control.fail('TASK8_PRICE_INVALID'); end if;
    perform pg_advisory_xact_lock(hashtextextended('plan:'||(payload->>'code'),0));
    select coalesce(max(version),0)+1 into version_no from saas_control.plan_versions where code=payload->>'code';
    insert into saas_control.plan_versions(code,version,name,amount_minor,currency,billing_interval,trial_days,grace_days,tax_bps,tax_reviewed,capabilities,limits,created_by)
      values(payload->>'code',version_no,payload->>'name',(payload->>'amountMinor')::bigint,payload->>'currency',payload->>'interval',
      (payload->>'trialDays')::integer,(payload->>'graceDays')::integer,(payload->>'taxBps')::integer,(payload->>'taxReviewed')::boolean,payload->'capabilities',payload->'limits',actor) returning * into p;
    result:=saas_control.plan_projection(p);
  when 'plans.retire' then
    perform saas_control.shape(payload,array['planVersionId','reason']);
    if length(btrim(payload->>'reason')) not between 8 and 500 then perform saas_control.fail('TASK8_REASON_REQUIRED'); end if;
    update saas_control.plan_versions set retired_at=coalesce(retired_at,clock_timestamp()) where id=(payload->>'planVersionId')::uuid returning * into p;
    if not found then perform saas_control.fail('TASK8_PLAN_NOT_FOUND'); end if;
    result:=saas_control.plan_projection(p);
  when 'subscriptions.assign','subscriptions.change' then
    perform saas_control.shape(payload,array['tenantId','planVersionId','mode','reason']);
    mode:=payload->>'mode'; reason:=payload->>'reason';
    if mode not in('trial','paid','complimentary') or length(btrim(reason)) not between 8 and 500 or l.state='archived' then perform saas_control.fail('TASK8_SUBSCRIPTION_INVALID'); end if;
    if operation='subscriptions.assign' and exists(select 1 from saas_control.subscriptions where tenant_id=tid) then perform saas_control.fail('TASK8_SUBSCRIPTION_EXISTS'); end if;
    if operation='subscriptions.change' and not exists(select 1 from saas_control.subscriptions where tenant_id=tid) then perform saas_control.fail('TASK8_SUBSCRIPTION_NOT_FOUND'); end if;
    if operation='subscriptions.change' and exists(select 1 from saas_control.subscriptions where tenant_id=tid
      and status<>'pending_payment' and period_ends_at>clock_timestamp()) then perform saas_control.fail('TASK8_PLAN_CHANGE_DEFER_UNTIL_PERIOD_END'); end if;
    select * into p from saas_control.plan_versions where id=(payload->>'planVersionId')::uuid and retired_at is null;
    if not found then perform saas_control.fail('TASK8_PLAN_NOT_FOUND'); end if;
    if not p.tax_reviewed then perform saas_control.fail('TASK8_SUBSCRIPTION_TAX_NOT_REVIEWED'); end if;
    value:=saas_control.usage(tid);
    if (value->>'properties')::bigint>(p.limits->>'properties')::bigint or (value->>'staff')::bigint>(p.limits->>'staff')::bigint
      or coalesce((value->>'rooms')::bigint,0)>(p.limits->>'rooms')::bigint or (value->>'outlets')::bigint>(p.limits->>'outlets')::bigint then perform saas_control.fail('TASK8_PLAN_BELOW_USAGE'); end if;
    if mode='trial' and (p.trial_days=0 or exists(select 1 from saas_control.trial_claims where tenant_id=tid)) then perform saas_control.fail('TASK8_TRIAL_ALREADY_USED_OR_UNAVAILABLE'); end if;
    ending:=clock_timestamp()+case when mode='trial' then make_interval(days=>p.trial_days) when p.billing_interval='month' then interval '1 month' else interval '1 year' end;
    insert into saas_control.contracts(tenant_id,plan_version_id,snapshot,mode,starts_at,ends_at,created_by)
      values(tid,p.id,saas_control.plan_projection(p),mode,clock_timestamp(),ending,actor) returning * into c;
    insert into saas_control.subscriptions(tenant_id,contract_id,status,trial_ends_at,period_ends_at,grace_ends_at)
      values(tid,c.id,case mode when 'trial' then 'trialing' when 'paid' then 'pending_payment' else 'complimentary' end,
        case when mode='trial' then ending else null end,ending,ending+make_interval(days=>p.grace_days))
      on conflict(tenant_id) do update set contract_id=excluded.contract_id,status=excluded.status,trial_ends_at=excluded.trial_ends_at,
        period_ends_at=excluded.period_ends_at,grace_ends_at=excluded.grace_ends_at,cancelled_at=null,updated_at=clock_timestamp();
    if mode='trial' then insert into saas_control.trial_claims(tenant_id,original_contract_id) values(tid,c.id); end if;
    result:=saas_control.subscription_projection(tid);
  when 'subscriptions.cancel' then
    perform saas_control.shape(payload,array['tenantId','reason']);
    if length(btrim(payload->>'reason')) not between 8 and 500 then perform saas_control.fail('TASK8_REASON_REQUIRED'); end if;
    update saas_control.subscriptions set status='cancelled',cancelled_at=clock_timestamp(),updated_at=clock_timestamp() where tenant_id=tid;
    if not found then perform saas_control.fail('TASK8_SUBSCRIPTION_NOT_FOUND'); end if;
    result:=saas_control.subscription_projection(tid);
  when 'trials.extend' then
    perform saas_control.shape(payload,array['tenantId','until','reason']);
    select * into s from saas_control.subscriptions where tenant_id=tid and status='trialing' for update;
    if not found then perform saas_control.fail('TASK8_TRIAL_NOT_FOUND'); end if;
    ending:=(payload->>'until')::timestamptz;
    if ending<=s.trial_ends_at or ending>clock_timestamp()+interval '366 days' or length(btrim(payload->>'reason')) not between 8 and 500 then perform saas_control.fail('TASK8_TRIAL_EXTENSION_INVALID'); end if;
    insert into saas_control.trial_extensions(tenant_id,previous_end,new_end,reason,actor_id) values(tid,s.trial_ends_at,ending,payload->>'reason',actor);
    update saas_control.subscriptions set trial_ends_at=ending,period_ends_at=ending,grace_ends_at=ending+(s.grace_ends_at-s.period_ends_at),updated_at=clock_timestamp() where tenant_id=tid;
    result:=saas_control.subscription_projection(tid);
  when 'invoices.create' then
    perform saas_control.shape(payload,array['tenantId','periodKey']);
    if payload->>'periodKey' is distinct from 'initial' then perform saas_control.fail('TASK8_PERIOD_SERVER_AUTHORITATIVE'); end if;
    select x.* into c from saas_control.contracts x join saas_control.subscriptions y on y.contract_id=x.id where y.tenant_id=tid;
    if not found or c.mode<>'paid' then perform saas_control.fail('TASK8_PAID_CONTRACT_REQUIRED'); end if;
    select * into inv from saas_control.invoices where tenant_id=tid and contract_id=c.id and period_key=payload->>'periodKey';
    if not found then
      amount:=(c.snapshot->>'amountMinor')::bigint;
      tax:=floor((amount::numeric*(c.snapshot->>'taxBps')::numeric+5000)/10000)::bigint;
      new_id:=gen_random_uuid();
      insert into saas_control.invoices(id,number,tenant_id,contract_id,period_key,period_start,period_end,amount_minor,tax_minor,total_minor,currency,snapshot,created_by)
        values(new_id,'SAAS-TEST-'||new_id::text,tid,c.id,'initial',c.starts_at,c.ends_at,amount,tax,amount+tax,c.snapshot->>'currency',c.snapshot||jsonb_build_object('contractId',c.id,'periodStart',c.starts_at,'periodEnd',c.ends_at,'taxRule','configured_basis_points_half_up','documentMode','test'),actor) returning * into inv;
    end if;
    result:=jsonb_build_object('invoiceId',inv.id,'number',inv.number,'amountMinor',inv.amount_minor,'taxMinor',inv.tax_minor,'totalMinor',inv.total_minor,'currency',inv.currency,'snapshot',inv.snapshot);
  when 'invoices.credit' then
    perform saas_control.shape(payload,array['tenantId','invoiceId','amountMinor','reason']);
    select * into inv from saas_control.invoices where id=(payload->>'invoiceId')::uuid and tenant_id=tid for update;
    if not found then perform saas_control.fail('TASK8_INVOICE_NOT_FOUND'); end if;
    if (payload->>'amountMinor')!~'^[1-9][0-9]{0,12}$' or length(btrim(payload->>'reason')) not between 8 and 500 then perform saas_control.fail('TASK8_CREDIT_INVALID'); end if;
    amount:=(payload->>'amountMinor')::bigint;
    select coalesce(sum(amount_minor),0) into credits from saas_control.credits where invoice_id=inv.id;
    if credits+amount>inv.total_minor then perform saas_control.fail('TASK8_CREDIT_EXCEEDS_INVOICE'); end if;
    insert into saas_control.credits(tenant_id,invoice_id,amount_minor,reason,created_by) values(tid,inv.id,amount,payload->>'reason',actor) returning id into new_id;
    result:=jsonb_build_object('creditId',new_id,'invoiceId',inv.id,'amountMinor',amount,'currency',inv.currency,'refundSent',false);
  when 'payments.record' then
    perform saas_control.shape(payload,array['tenantId','invoiceId','provider','mode','paymentId','eventId','amountMinor','currency','status']);
    if payload->>'provider'<>'mock' or payload->>'mode'<>'test' or (payload->>'paymentId')!~'^mock_[a-zA-Z0-9_-]{1,100}$'
      or (payload->>'eventId')!~'^mock_[a-zA-Z0-9_-]{1,100}$' or payload->>'status' not in('captured','failed') then perform saas_control.fail('TASK8_MOCK_TEST_ONLY'); end if;
    select * into inv from saas_control.invoices where id=(payload->>'invoiceId')::uuid and tenant_id=tid for update;
    if not found then perform saas_control.fail('TASK8_INVOICE_NOT_FOUND'); end if;
    select pe.* into payment from saas_control.payment_evidence pe where pe.provider='mock' and pe.mode='test' and pe.event_id=payload->>'eventId';
    if found then
      if payment.evidence_digest<>digest then perform saas_control.fail('TASK8_PAYMENT_EVIDENCE_CONFLICT'); end if;
      result:=jsonb_build_object('paymentEvidenceId',payment.id,'invoiceId',inv.id,'duplicate',true,'providerMode','mock_test');
    else
      if (payload->>'amountMinor')!~'^[0-9]{1,13}$' or (payload->>'amountMinor')::bigint<>inv.total_minor or payload->>'currency'<>inv.currency then perform saas_control.fail('TASK8_PAYMENT_AMOUNT_CURRENCY_MISMATCH'); end if;
      if exists(select 1 from saas_control.payment_evidence pe where pe.provider='mock' and pe.mode='test' and pe.payment_id=payload->>'paymentId'
        and (pe.invoice_id<>inv.id or pe.tenant_id<>tid or pe.amount_minor<>inv.total_minor or pe.currency<>inv.currency or pe.status=payload->>'status'))
        or (payload->>'status'='captured' and exists(select 1 from saas_control.payment_evidence pe where pe.invoice_id=inv.id and pe.status='captured')) then perform saas_control.fail('TASK8_PAYMENT_EVIDENCE_CONFLICT'); end if;
      insert into saas_control.payment_evidence(tenant_id,invoice_id,provider,mode,payment_id,event_id,amount_minor,currency,status,evidence_digest)
        values(tid,inv.id,'mock','test',payload->>'paymentId',payload->>'eventId',inv.total_minor,inv.currency,payload->>'status',digest) returning id into new_id;
      if payload->>'status'='captured' then
        update saas_control.subscriptions set status='test_active',updated_at=clock_timestamp() where tenant_id=tid and contract_id=inv.contract_id and status='pending_payment';
      end if;
      result:=jsonb_build_object('paymentEvidenceId',new_id,'invoiceId',inv.id,'status',payload->>'status','providerMode','mock_test','providerVerified',false,'chargedCustomer',false);
    end if;
  when 'domains.claim' then
    perform saas_control.shape(payload,array['tenantId','propertyId','hostname','kind']);
    hostname:=lower(btrim(payload->>'hostname'));
    if pid is distinct from (payload->>'propertyId')::bigint or hostname is distinct from payload->>'hostname'
      or length(hostname)>253 or hostname !~'^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$'
      or hostname ~ '(^|\.)(localhost|local|internal|invalid|test)$' or payload->>'kind' not in('custom','platform') then perform saas_control.fail('TASK8_HOST_INVALID'); end if;
    perform pg_advisory_xact_lock(hashtextextended('domain:'||hostname,0));
    if exists(select 1 from public.hotels where id<>pid and (lower(primary_domain)=hostname or lower(subdomain)=split_part(hostname,'.',1))) then perform saas_control.fail('TASK8_DOMAIN_CONFLICT'); end if;
    if exists(select 1 from saas_control.domains d where d.hostname=lower(btrim(payload->>'hostname'))) then perform saas_control.fail('TASK8_DOMAIN_CONFLICT'); end if;
    challenge:='saas-verify-'||gen_random_uuid()::text;
    insert into saas_control.domains(tenant_id,property_id,hostname,kind,challenge_digest) values(tid,pid,hostname,payload->>'kind',encode(sha256(convert_to(challenge,'UTF8')),'hex')) returning id into new_id;
    result:=jsonb_build_object('domainId',new_id,'hostname',hostname,'state','claimed','dnsChallenge',challenge,'dnsChanged',false,'tlsReady',false);
  when 'domains.verify' then
    perform saas_control.shape(payload,array['tenantId','domainId','evidenceDigest','simulation']);
    if payload->'simulation'<>'true'::jsonb or (payload->>'evidenceDigest')!~'^[a-f0-9]{64}$' then perform saas_control.fail('TASK8_DOMAIN_SIMULATION_ONLY'); end if;
    update saas_control.domains set state='simulated',evidence_digest=payload->>'evidenceDigest',verified_at=clock_timestamp() where id=(payload->>'domainId')::uuid and tenant_id=tid returning * into dom;
    if not found then perform saas_control.fail('TASK8_DOMAIN_NOT_FOUND'); end if;
    result:=jsonb_build_object('domainId',dom.id,'state','simulated','ownershipVerified',false,'tlsReady',false,'publicRoutingChanged',false);
  when 'usage.get' then
    perform saas_control.shape(payload,array['tenantId']); result:=saas_control.usage(tid);
  when 'support.grant' then
    perform saas_control.shape(payload,array['tenantId','propertyId','adminUserId','capabilities','expiresAt','reason']);
    ending:=(payload->>'expiresAt')::timestamptz;
    if pid is distinct from (payload->>'propertyId')::bigint or ending<=clock_timestamp() or ending>clock_timestamp()+interval '8 hours'
      or length(btrim(payload->>'reason')) not between 8 and 500 or jsonb_typeof(payload->'capabilities')<>'array'
      or jsonb_array_length(payload->'capabilities') not between 1 and 3
      or exists(select 1 from jsonb_array_elements_text(payload->'capabilities') k where k not in('configuration.read','usage.read','readiness.read')) then perform saas_control.fail('TASK8_SUPPORT_SCOPE_INVALID'); end if;
    if not exists(select 1 from public.admin_users where id=(payload->>'adminUserId')::bigint and is_active) then perform saas_control.fail('TASK8_SUPPORT_PRINCIPAL_INVALID'); end if;
    insert into saas_control.support_grants(tenant_id,property_id,admin_user_id,capabilities,reason,expires_at,approved_by)
      values(tid,pid,(payload->>'adminUserId')::bigint,payload->'capabilities',payload->>'reason',ending,actor) returning id into new_id;
    result:=jsonb_build_object('grantId',new_id,'tenantId',tid,'expiresAt',ending,'metadataOnly',true,'operationalAccessGranted',false);
  when 'support.revoke' then
    perform saas_control.shape(payload,array['tenantId','grantId','reason']);
    if length(btrim(payload->>'reason')) not between 8 and 500 then perform saas_control.fail('TASK8_REASON_REQUIRED'); end if;
    update saas_control.support_grants set revoked_at=coalesce(revoked_at,clock_timestamp()) where id=(payload->>'grantId')::uuid and tenant_id=tid returning id into new_id;
    if not found then perform saas_control.fail('TASK8_SUPPORT_GRANT_NOT_FOUND'); end if;
    result:=jsonb_build_object('grantId',new_id,'revoked',true);
  when 'audit.list' then
    perform saas_control.shape(payload,array[]::text[],array['tenantId']);
    select jsonb_build_object('events',coalesce(jsonb_agg(to_jsonb(x) order by x.id desc),'[]'::jsonb)) into result
      from(select id,actor_id as "actorId",tenant_id as "tenantId",audit_events.operation,before_evidence as "before",after_evidence as "after",created_at as "createdAt" from saas_control.audit_events
      where tid is null or tenant_id=tid order by id desc limit 200) x;
  when 'legacy.check' then
    perform saas_control.shape(payload,array['propertyId','patch']);
    if exists(select 1 from saas_control.tenant_lifecycle where property_id=(payload->>'propertyId')::bigint)
      and exists(select 1 from jsonb_object_keys(payload->'patch') k where k in('tenant_id','tenantId','slug','is_active','isActive','primary_domain','primaryDomain','subdomain')) then perform saas_control.fail('TASK8_MANAGED_PROPERTY_LEGACY_MUTATION_DENIED'); end if;
    result:=jsonb_build_object('allowed',true);
  else perform saas_control.fail('TASK8_OPERATION_UNKNOWN');
  end case;
  if not read_operation then
    if after_data='{}'::jsonb then after_data:=result-'dnsChallenge'; end if;
    -- Values are intentionally omitted from audit: no email, phone, PIN/hash,
    -- bearer/session data, gateway credentials, domain challenge or raw payload.
    insert into saas_control.audit_events(actor_id,tenant_id,operation,before_evidence,after_evidence,request_digest)
      values(actor,tid,operation,before_data,after_data,digest);
    insert into saas_control.idempotency(actor_id,key,operation,request_digest,response) values(actor,idempotency_key,operation,digest,result);
  end if;
  return result;
end $$;

-- Credential-safe registration reuses hotel_staff_access; credential material is
-- never accepted by generic execute(), persisted in audit, or returned.
create function saas_control.register_owner(session_uuid uuid, session_version bigint, tenant_uuid uuid, property_bigint bigint,
  display_name text, credential_digest text, bcrypt_hash text, idempotency_key text, stepup_token text) returns jsonb
language plpgsql security definer set search_path=pg_catalog,saas_control as $$
declare actor bigint; body jsonb; digest text; prior saas_control.idempotency; owner_id bigint; slug text; result jsonb; n bigint; lim bigint;
begin
  body:=jsonb_build_object('tenantId',tenant_uuid::text,'propertyId',property_bigint::text,'displayName',display_name,'credentialDigest',credential_digest);
  actor:=saas_control.authorize(session_uuid,session_version,'owner.register',tenant_uuid);
  if idempotency_key is null or idempotency_key !~'^[a-zA-Z0-9_.:-]{8,120}$' or credential_digest !~'^[a-f0-9]{64}$'
    or length(btrim(display_name)) not between 2 and 120 or bcrypt_hash !~'^\$2[aby]\$[0-9]{2}\$[./A-Za-z0-9]{53}$' then perform saas_control.fail('TASK8_OWNER_REGISTRATION_INVALID'); end if;
  digest:=saas_control.digest(body);
  perform pg_advisory_xact_lock(hashtextextended(actor::text||':'||idempotency_key,0));
  select * into prior from saas_control.idempotency i where i.actor_id=actor and i.key=idempotency_key;
  if found then
    if prior.operation<>'owner.register' or prior.request_digest<>digest then perform saas_control.fail('TASK8_IDEMPOTENCY_CONFLICT'); end if;
    return prior.response||jsonb_build_object('replayed',true);
  end if;
  perform saas_control.consume_stepup(session_uuid,session_version,'owner.register',body,stepup_token);
  perform 1 from saas_control.tenant_lifecycle where tenant_id=tenant_uuid and property_id=property_bigint and state in('draft','configuring','blocked') for update;
  if not found then perform saas_control.fail('TASK8_OWNER_SCOPE_INVALID'); end if;
  select h.slug into slug from public.hotels h where h.tenant_id=tenant_uuid and h.id=property_bigint;
  if slug is null then perform saas_control.fail('TASK8_OWNER_SCOPE_INVALID'); end if;
  if exists(select 1 from public.hotel_staff_access where tenant_id=tenant_uuid and property_id=property_bigint and role='owner' and is_active) then perform saas_control.fail('TASK8_OWNER_ALREADY_REGISTERED'); end if;
  select count(*) into n from public.hotel_staff_access where tenant_id=tenant_uuid and is_active;
  select (c.snapshot#>>'{limits,staff}')::bigint into lim from saas_control.subscriptions s join saas_control.contracts c on c.id=s.contract_id where s.tenant_id=tenant_uuid;
  if lim is not null and n>=lim then perform saas_control.fail('TASK8_STAFF_LIMIT_REACHED'); end if;
  insert into public.hotel_staff_access(tenant_id,property_id,hotel_slug,display_name,role,kds_role,pin_hash,is_active)
    values(tenant_uuid,property_bigint,slug,display_name,'owner','general',bcrypt_hash,true) returning id into owner_id;
  result:=jsonb_build_object('ownerId',owner_id::text,'tenantId',tenant_uuid,'propertyId',property_bigint::text,'role','owner','loginAvailable',false,'message','Existing staff identity registered; inactive draft remains unavailable for normal hotel login.');
  insert into saas_control.audit_events(actor_id,tenant_id,operation,after_evidence,request_digest) values(actor,tenant_uuid,'owner.register',result-'message',digest);
  insert into saas_control.idempotency(actor_id,key,operation,request_digest,response) values(actor,idempotency_key,'owner.register',digest,result);
  return result;
end $$;

-- Pure boundary policy for deterministic tests. Runtime callers cannot choose
-- its clock; the only exposed access entry point supplies server time below.
create function saas_control.commercial_window_allowed(recorded_status text,period_end timestamptz,grace_end timestamptz,decision_at timestamptz)
returns boolean language sql immutable set search_path=pg_catalog as $$
  select coalesce(($1 in('trialing','test_active','complimentary') and $4<$3)
    or ($1='cancelled' and $4<$2),false)
$$;

create function saas_control.can_use(session_uuid uuid, session_version bigint, tenant_uuid uuid, property_bigint bigint,
  capability text, operation text) returns jsonb language plpgsql security definer set search_path=pg_catalog,saas_control as $$
declare staff bigint; l saas_control.tenant_lifecycle; s saas_control.subscriptions; c saas_control.contracts; permitted boolean; why text;
  decision_time timestamptz:=clock_timestamp();
begin
  perform set_config('saas.session_id',session_uuid::text,true);
  perform set_config('saas.tenant_id',tenant_uuid::text,true);
  select a.staff_access_id into staff from public.auth_sessions a join public.hotel_staff_access f on f.id=a.staff_access_id
    join public.hotels h on h.id=f.property_id and h.tenant_id=f.tenant_id join public.tenants t on t.id=f.tenant_id
    where a.id=session_uuid and a.version=session_version and a.principal_type='hotel_staff' and a.revoked_at is null
      and a.refresh_expires_at>clock_timestamp() and a.latest_access_expires_at>clock_timestamp()
      and a.tenant_id=tenant_uuid and a.property_id=property_bigint and f.tenant_id=tenant_uuid and f.property_id=property_bigint
      and f.is_active and h.is_active and t.status='active';
  if staff is null then perform saas_control.fail('TASK8_STAFF_SCOPE_INVALID'); end if;
  if capability not in('pms','pos','qr_ordering','reporting','website','continuity') or operation not in('read','create','complete','refund','reconcile','export','configure','security') then perform saas_control.fail('TASK8_ENTITLEMENT_INPUT_INVALID'); end if;
  select * into l from saas_control.tenant_lifecycle where tenant_id=tenant_uuid;
  if not found or not exists(select 1 from saas_control.runtime_config where enabled) then return jsonb_build_object('allowed',true,'managed',false,'reason','unmanaged_or_disabled'); end if;
  if operation in('read','complete','refund','reconcile','export','security') then return jsonb_build_object('allowed',true,'managed',true,'reason','financial_and_operational_continuity'); end if;
  if l.state in('blocked','suspended','archived') then return jsonb_build_object('allowed',false,'managed',true,'reason','tenant_restricted'); end if;
  select * into s from saas_control.subscriptions where tenant_id=tenant_uuid;
  if not found then return jsonb_build_object('allowed',false,'managed',true,'reason','subscription_missing'); end if;
  select * into c from saas_control.contracts where id=s.contract_id;
  permitted:=saas_control.commercial_window_allowed(s.status,s.period_ends_at,s.grace_ends_at,decision_time)
    and (capability='continuity' or coalesce((c.snapshot#>>array['capabilities',capability])::boolean,false));
  why:=case when s.status='cancelled' and decision_time<s.period_ends_at then 'cancelled_paid_through'
    when s.status in('cancelled','suspended','pending_payment') then 'subscription_restricted'
    when decision_time>=s.grace_ends_at then 'subscription_expired'
    when capability<>'continuity' and not coalesce((c.snapshot#>>array['capabilities',capability])::boolean,false) then 'capability_not_entitled'
    when decision_time>=s.period_ends_at then 'grace' else 'entitled' end;
  return jsonb_build_object('allowed',permitted,'managed',true,'reason',why,'limits',c.snapshot->'limits','contractId',c.id,'productionBillingEnabled',false);
end $$;

-- Every helper is private. Only these four constrained entry points are callable
-- by the existing server runtime, never directly by Supabase API roles.
-- Resource quotas must protect the actual resource write, not just an HTTP
-- precheck. These additive triggers serialize with setup and plan admission.
create function saas_control.resource_quota_guard() returns trigger
language plpgsql security definer set search_path=pg_catalog,saas_control as $$
declare tid uuid; l saas_control.tenant_lifecycle; s saas_control.subscriptions;
  c saas_control.contracts; resource text; used bigint; maximum bigint;
begin
  if not exists(select 1 from saas_control.runtime_config where enabled) then return new; end if;
  tid:=new.tenant_id;
  if tid is null then return new; end if; -- canonical ownership constraints remain authoritative
  if tg_table_name='hotel_staff_access' then
    if new.is_active is not true then return new; end if;
    if tg_op='UPDATE' and old.is_active is true and old.tenant_id is not distinct from tid then return new; end if;
    resource:='staff';
  elsif tg_table_name='rooms' then resource:='rooms';
  elsif tg_table_name='hotels' then resource:='properties';
  else perform saas_control.fail('TASK8_RESOURCE_UNKNOWN'); end if;
  select * into l from saas_control.tenant_lifecycle where tenant_id=tid for update;
  if not found then return new; end if;
  -- Also advance the physical row version. Concurrent repeatable-read writers
  -- must serialize/retry rather than count from an earlier quota snapshot.
  update saas_control.tenant_lifecycle set updated_at=updated_at where tenant_id=tid;
  perform set_config('saas.tenant_id',tid::text,true);
  if l.state in('suspended','archived','blocked') then perform saas_control.fail('TASK8_RESOURCE_CREATION_RESTRICTED'); end if;
  select * into s from saas_control.subscriptions where tenant_id=tid;
  if not found then
    -- Unsubscribed inactive drafts may prepare explicit configuration; assigning
    -- terms later checks all realized usage before readiness can pass.
    if exists(select 1 from public.hotels where tenant_id=tid and is_active) then perform saas_control.fail('TASK8_SUBSCRIPTION_REQUIRED'); end if;
    return new;
  end if;
  if not saas_control.commercial_window_allowed(s.status,s.period_ends_at,s.grace_ends_at,clock_timestamp()) then perform saas_control.fail('TASK8_SUBSCRIPTION_RESTRICTED'); end if;
  select * into c from saas_control.contracts where id=s.contract_id;
  maximum:=(c.snapshot#>>array['limits',resource])::bigint;
  if maximum is null then perform saas_control.fail('TASK8_RESOURCE_LIMIT_MISSING'); end if;
  if resource='staff' then select count(*) into used from public.hotel_staff_access where tenant_id=tid and is_active;
  elsif resource='rooms' then select count(*) into used from public.rooms where tenant_id=tid;
  else select count(*) into used from public.hotels where tenant_id=tid; end if;
  if used>=maximum then perform saas_control.fail('TASK8_RESOURCE_LIMIT_REACHED'); end if;
  return new;
end $$;
create trigger task8_resource_quota before insert on public.hotels for each row execute function saas_control.resource_quota_guard();
create trigger task8_resource_quota before insert or update of is_active,tenant_id on public.hotel_staff_access for each row execute function saas_control.resource_quota_guard();
create trigger task8_resource_quota before insert on public.rooms for each row execute function saas_control.resource_quota_guard();

do $final_ownership$
declare r record;
begin
  for r in select tablename from pg_catalog.pg_tables where schemaname='saas_control' loop
    execute format('alter table saas_control.%I owner to saas_control_owner',r.tablename);
  end loop;
end
$final_ownership$;

do $functions$
declare r record;
begin
  for r in select p.oid::regprocedure identity from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace where n.nspname='saas_control' loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role, app_tenant_runtime',r.identity);
    execute format('alter function %s owner to saas_control_owner',r.identity);
  end loop;
end
$functions$;
alter schema saas_control owner to saas_control_owner;
set local role saas_control_owner;
-- PUBLIC execution is a global built-in default; a per-schema REVOKE cannot
-- remove it. This dedicated role owns only the new control-plane objects.
alter default privileges for role saas_control_owner revoke execute on functions from public;
alter default privileges for role saas_control_owner in schema saas_control revoke all on tables from public;
grant execute on function saas_control.execute(uuid,bigint,text,jsonb,text,text),saas_control.issue_stepup(uuid,bigint,text,jsonb),
  saas_control.register_owner(uuid,bigint,uuid,bigint,text,text,text,text,text),saas_control.can_use(uuid,bigint,uuid,bigint,text,text) to app_tenant_runtime;
-- Assert actual initial state while temporary owner authority is still held.
-- Catalog-only verification cannot claim current private runtime values.
do $install_invariants$
begin
  if (select count(*) from saas_control.runtime_config)<>1
    or not exists(select 1 from saas_control.runtime_config where singleton and not enabled
      and not production_activation and provider_mode='mock_test')
    or exists(select 1 from saas_control.admin_grants)
    or exists(select 1 from saas_control.tenant_lifecycle) then
    raise exception 'TASK8_INSTALL_DEFAULT_OFF_INVARIANT_FAILED';
  end if;
end
$install_invariants$;

do $restore_installer$
begin
  execute format('set local role %I',current_setting('saas.task8_installer'));
end
$restore_installer$;
do $membership_cleanup$
begin
  execute format('revoke saas_control_owner from %I granted by %I restrict',current_user,current_user);
  if exists(select 1 from pg_catalog.pg_auth_members where roleid=(select oid from pg_catalog.pg_roles where rolname='saas_control_owner')
    and (inherit_option or set_option)) then raise exception 'TASK8_USABLE_OWNER_MEMBERSHIP_REMAINS'; end if;
end
$membership_cleanup$;
commit;
