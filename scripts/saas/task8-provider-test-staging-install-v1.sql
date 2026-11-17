-- TASK 8 / PROVIDER-TEST-STAGING-INSTALL-20. isolated_staging bshkrtyrykaxaypzntzv.
-- Only the new provider TEST namespace is installed. Runtime and billing stay OFF.
begin isolation level read committed;
set local lock_timeout='2s';set local statement_timeout='30s';set local search_path=pg_catalog,public;
do $provider_install_guard$begin
 if current_user<>'postgres' or session_user<>'postgres' or current_database()<>'postgres'
   or current_setting('server_version_num')::integer/10000<>17
   or not exists(select from pg_roles where rolname='postgres' and rolcanlogin and not rolsuper and rolbypassrls and rolcreaterole)
   then raise exception 'TASK8_PROVIDER_INSTALL_AUTHORITY_MISMATCH';end if;
 perform pg_advisory_xact_lock(hashtextextended('task8-provider-staging-install-20',0));
 if ((select (v - array['capturedAt','transactionReadOnly','providerNamespacePresent','providerObjects','providerRoutines'])
    ||jsonb_build_object('namespaces',(select jsonb_agg(x order by x->>'name')from jsonb_array_elements(v->'namespaces')x
      where x->>'name'<>'saas_billing_test')) from(select (select jsonb_build_object(
  'check', 'TASK8_PROVIDER_TEST_INFRASTRUCTURE_PREFLIGHT_V1',
  'capturedAt', current_timestamp,
  'transactionReadOnly', current_setting('transaction_read_only'),
  'serverMajor', current_setting('server_version_num')::integer / 10000,
  'operator', (select jsonb_build_object('role', current_user, 'sessionRole', session_user,
    'login', rolcanlogin, 'superuser', rolsuper, 'bypassRls', rolbypassrls, 'createRole', rolcreaterole,
    'databaseCreate', has_database_privilege(current_user, current_database(), 'CREATE')) from pg_roles where rolname = current_user),
  'runtimeConfig', (select jsonb_build_object('rows', count(*), 'enabled', bool_or(enabled),
    'productionActivation', bool_or(production_activation), 'providerMode', max(provider_mode)) from saas_control.runtime_config),
  'safetyCounts', jsonb_build_object(
    'adminGrants', (select count(*) from saas_control.admin_grants),
    'managedTenants', (select count(*) from saas_control.tenant_lifecycle),
    'planVersions', (select count(*) from saas_control.plan_versions),
    'contracts', (select count(*) from saas_control.contracts),
    'subscriptions', (select count(*) from saas_control.subscriptions),
    'invoices', (select count(*) from saas_control.invoices),
    'paymentEvidence', (select count(*) from saas_control.payment_evidence)),
  'roles', (select jsonb_agg(jsonb_build_object('name', rolname, 'login', rolcanlogin, 'inherit', rolinherit,
    'superuser', rolsuper, 'bypassRls', rolbypassrls, 'createRole', rolcreaterole, 'createDb', rolcreatedb,
    'replication', rolreplication) order by rolname) from pg_roles
    where rolname in ('saas_control_owner', 'app_tenant_runtime', 'supabase_admin', 'anon', 'authenticated', 'service_role')),
  'memberships', (select coalesce(jsonb_agg(jsonb_build_object('role', r.rolname, 'member', u.rolname,
    'grantor', g.rolname, 'admin', m.admin_option, 'inherit', m.inherit_option, 'set', m.set_option)
    order by r.rolname, u.rolname, g.rolname), '[]'::jsonb)
    from pg_auth_members m join pg_roles r on r.oid = m.roleid join pg_roles u on u.oid = m.member
    join pg_roles g on g.oid = m.grantor
    where r.rolname in ('saas_control_owner', 'app_tenant_runtime') or u.rolname in ('saas_control_owner', 'app_tenant_runtime')),
  'operatorRoleAccess', jsonb_build_object(
    'ownerSet', pg_has_role(current_user, 'saas_control_owner', 'SET'),
    'ownerUsage', pg_has_role(current_user, 'saas_control_owner', 'USAGE'),
    'runtimeSet', pg_has_role(current_user, 'app_tenant_runtime', 'SET'),
    'runtimeUsage', pg_has_role(current_user, 'app_tenant_runtime', 'USAGE')),
  'namespaces', (select jsonb_agg(jsonb_build_object('name', n.nspname, 'owner', r.rolname,
    'aclFingerprint', md5(n.nspacl::text)) order by n.nspname)
    from pg_namespace n join pg_roles r on r.oid = n.nspowner where n.nspname in ('public', 'saas_control', 'saas_billing_test')),
  'providerNamespacePresent', to_regnamespace('saas_billing_test') is not null,
  'providerObjects', (select coalesce(jsonb_agg(jsonb_build_object('name', c.relname, 'kind', c.relkind,
    'owner', r.rolname, 'rls', c.relrowsecurity, 'forceRls', c.relforcerowsecurity) order by c.relname), '[]'::jsonb)
    from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_roles r on r.oid = c.relowner
    where n.nspname = 'saas_billing_test'),
  'providerRoutines', (select coalesce(jsonb_agg(jsonb_build_object('name', p.proname,
    'arguments', pg_get_function_identity_arguments(p.oid), 'owner', r.rolname, 'definer', p.prosecdef,
    'fingerprintLf', md5(replace(pg_get_functiondef(p.oid), E'\r\n', E'\n'))) order by p.proname, p.oid), '[]'::jsonb)
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace join pg_roles r on r.oid = p.proowner
    where n.nspname = 'saas_billing_test' and p.prokind = 'f'),
  'canonicalRelations', (select jsonb_agg(jsonb_build_object('relation', c.oid::regclass::text,
    'owner', r.rolname, 'kind', c.relkind, 'rls', c.relrowsecurity, 'forceRls', c.relforcerowsecurity,
    'aclFingerprint', md5(c.relacl::text), 'rowSecurityActiveForOperator', row_security_active(c.oid)) order by c.oid::regclass::text)
    from pg_class c join pg_roles r on r.oid = c.relowner where c.oid in (
      'public.tenants'::regclass, 'public.hotels'::regclass, 'public.admin_users'::regclass, 'public.auth_sessions'::regclass,
      'saas_control.runtime_config'::regclass, 'saas_control.admin_grants'::regclass, 'saas_control.tenant_lifecycle'::regclass,
      'saas_control.plan_versions'::regclass, 'saas_control.contracts'::regclass, 'saas_control.subscriptions'::regclass,
      'saas_control.invoices'::regclass, 'saas_control.payment_evidence'::regclass, 'saas_control.audit_events'::regclass)),
  'controlRoutines', (select jsonb_agg(jsonb_build_object('name', p.proname,
    'arguments', pg_get_function_identity_arguments(p.oid), 'owner', r.rolname, 'definer', p.prosecdef,
    'fingerprintLf', md5(replace(pg_get_functiondef(p.oid), E'\r\n', E'\n')),
    'aclFingerprint', md5(p.proacl::text)) order by p.proname, p.oid)
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace join pg_roles r on r.oid = p.proowner
    where n.nspname = 'saas_control' and p.prokind = 'f'),
  'ownerDefaultAcls', (select coalesce(jsonb_agg(jsonb_build_object('role', r.rolname,
    'namespace', coalesce(n.nspname, 'GLOBAL'), 'objectType', d.defaclobjtype, 'fingerprint', md5(d.defaclacl::text),
    'grants', (select coalesce(jsonb_agg(jsonb_build_object('grantor', g.rolname,
      'grantee', coalesce(u.rolname, 'PUBLIC'), 'privilege', x.privilege_type, 'grantable', x.is_grantable)
      order by x.grantee, x.grantor, x.privilege_type), '[]'::jsonb)
      from aclexplode(d.defaclacl) x join pg_roles g on g.oid = x.grantor left join pg_roles u on u.oid = x.grantee))
    order by d.defaclnamespace, d.defaclobjtype), '[]'::jsonb)
    from pg_default_acl d join pg_roles r on r.oid = d.defaclrole left join pg_namespace n on n.oid = d.defaclnamespace
    where r.rolname = 'saas_control_owner'),
  'scope', 'CATALOG_METADATA_AND_SEVEN_SAFETY_COUNTS_ONLY'
))::jsonb v)q)) is distinct from ((select (v - array['capturedAt','transactionReadOnly','providerNamespacePresent','providerObjects','providerRoutines'])
    ||jsonb_build_object('namespaces',(select jsonb_agg(x order by x->>'name')from jsonb_array_elements(v->'namespaces')x
      where x->>'name'<>'saas_billing_test')) from(select ('{"check":"TASK8_PROVIDER_TEST_INFRASTRUCTURE_PREFLIGHT_V1","roles":[{"name":"anon","login":false,"inherit":true,"createDb":false,"bypassRls":false,"superuser":false,"createRole":false,"replication":false},{"name":"app_tenant_runtime","login":true,"inherit":false,"createDb":false,"bypassRls":false,"superuser":false,"createRole":false,"replication":false},{"name":"authenticated","login":false,"inherit":true,"createDb":false,"bypassRls":false,"superuser":false,"createRole":false,"replication":false},{"name":"saas_control_owner","login":false,"inherit":false,"createDb":false,"bypassRls":false,"superuser":false,"createRole":false,"replication":false},{"name":"service_role","login":false,"inherit":true,"createDb":false,"bypassRls":true,"superuser":false,"createRole":false,"replication":false},{"name":"supabase_admin","login":true,"inherit":true,"createDb":true,"bypassRls":true,"superuser":true,"createRole":true,"replication":true}],"scope":"CATALOG_METADATA_AND_SEVEN_SAFETY_COUNTS_ONLY","operator":{"role":"postgres","login":true,"bypassRls":true,"superuser":false,"createRole":true,"sessionRole":"postgres","databaseCreate":true},"capturedAt":"2026-11-14T05:25:58.864939+00:00","namespaces":[{"name":"public","owner":"pg_database_owner","aclFingerprint":"f425c6c194f044e98025cceda15aaa66"},{"name":"saas_control","owner":"saas_control_owner","aclFingerprint":"6733db4eafa60f1c585bb2d3abaebc98"}],"memberships":[{"set":false,"role":"app_tenant_runtime","admin":true,"member":"postgres","grantor":"supabase_admin","inherit":false},{"set":false,"role":"saas_control_owner","admin":true,"member":"postgres","grantor":"supabase_admin","inherit":false}],"serverMajor":17,"safetyCounts":{"invoices":0,"contracts":0,"adminGrants":0,"planVersions":0,"subscriptions":0,"managedTenants":0,"paymentEvidence":0},"runtimeConfig":{"rows":1,"enabled":false,"providerMode":"mock_test","productionActivation":false},"controlRoutines":[{"name":"assert_unused_draft","owner":"saas_control_owner","definer":false,"arguments":"tid uuid, pid bigint","fingerprintLf":"9ae932fe0e7fe375aca54cf998d28f36","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"authorize","owner":"saas_control_owner","definer":false,"arguments":"session_uuid uuid, session_version bigint, operation text, tenant_uuid uuid","fingerprintLf":"6c78323fa05cc30f76b7d54f01aaa381","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"can_use","owner":"saas_control_owner","definer":true,"arguments":"session_uuid uuid, session_version bigint, tenant_uuid uuid, property_bigint bigint, capability text, operation text","fingerprintLf":"82edd7411e7e11f6fc9a4a005549b3ff","aclFingerprint":"8e4762dddde844d4e3a92579273aaff9"},{"name":"commercial_window_allowed","owner":"saas_control_owner","definer":false,"arguments":"recorded_status text, period_end timestamp with time zone, grace_end timestamp with time zone, decision_at timestamp with time zone","fingerprintLf":"0c371be5f136c58cac2fa588ce4ef41b","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"consume_stepup","owner":"saas_control_owner","definer":false,"arguments":"session_uuid uuid, session_version bigint, operation text, payload jsonb, token text","fingerprintLf":"391e6fd2895daeb4069726b67106b029","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"digest","owner":"saas_control_owner","definer":false,"arguments":"value jsonb","fingerprintLf":"3e013c8825af4f8fa8f3a04c7488daa4","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"execute","owner":"saas_control_owner","definer":true,"arguments":"session_uuid uuid, session_version bigint, operation text, payload jsonb, idempotency_key text, stepup_token text","fingerprintLf":"a49edfff5c2e96bd5d4c05e080380c12","aclFingerprint":"8e4762dddde844d4e3a92579273aaff9"},{"name":"fail","owner":"saas_control_owner","definer":false,"arguments":"code text","fingerprintLf":"43bdf85c85f6007521a3037b9aacb12c","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"immutable_plan","owner":"saas_control_owner","definer":false,"arguments":"","fingerprintLf":"29cff1daf602deda084839d83e7f31a6","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"immutable_record","owner":"saas_control_owner","definer":false,"arguments":"","fingerprintLf":"c13edcc788e90a5ba9e88c92bf7dc272","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"issue_stepup","owner":"saas_control_owner","definer":true,"arguments":"session_uuid uuid, session_version bigint, operation text, payload jsonb","fingerprintLf":"84fd914dddaf0d5cdd59230ba83964f3","aclFingerprint":"8e4762dddde844d4e3a92579273aaff9"},{"name":"plan_projection","owner":"saas_control_owner","definer":false,"arguments":"p saas_control.plan_versions","fingerprintLf":"5c9a6242f36aefc8bb449cd9b12be0a8","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"readiness","owner":"saas_control_owner","definer":false,"arguments":"tid uuid","fingerprintLf":"a6e678bdf8cce5f8099bef81344cb3f9","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"realize_step","owner":"saas_control_owner","definer":false,"arguments":"tid uuid, pid bigint, step text, value jsonb","fingerprintLf":"d72b558e158d89cdd13cc1cbece4cf75","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"register_owner","owner":"saas_control_owner","definer":true,"arguments":"session_uuid uuid, session_version bigint, tenant_uuid uuid, property_bigint bigint, display_name text, credential_digest text, bcrypt_hash text, idempotency_key text, stepup_token text","fingerprintLf":"5be409da1f0e998dfe6e5f84d97ccd77","aclFingerprint":"8e4762dddde844d4e3a92579273aaff9"},{"name":"resource_quota_guard","owner":"saas_control_owner","definer":true,"arguments":"","fingerprintLf":"d37d61becb1e9aa57d9fb3a566519dca","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"sensitive","owner":"saas_control_owner","definer":false,"arguments":"operation text","fingerprintLf":"13d611fb556a8e2cbaccd00b71babcdd","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"shape","owner":"saas_control_owner","definer":false,"arguments":"value jsonb, required text[], optional text[]","fingerprintLf":"63b59488c16839bad95e76d240fb8872","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"subscription_projection","owner":"saas_control_owner","definer":false,"arguments":"tid uuid","fingerprintLf":"72945ddcfa2258ffce0501615f433e7c","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"tenant_projection","owner":"saas_control_owner","definer":false,"arguments":"l saas_control.tenant_lifecycle","fingerprintLf":"e04d388755455c1dc806866e73a78e64","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"usage","owner":"saas_control_owner","definer":false,"arguments":"tid uuid","fingerprintLf":"2854d5edcf62ece257f98b6edf44db6f","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"validate_step","owner":"saas_control_owner","definer":false,"arguments":"kind text, step text, value jsonb","fingerprintLf":"581595eb711b276c8297226d79cd6536","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"}],"providerObjects":[],"ownerDefaultAcls":[{"role":"saas_control_owner","grants":[{"grantee":"saas_control_owner","grantor":"saas_control_owner","grantable":false,"privilege":"EXECUTE"}],"namespace":"GLOBAL","objectType":"f","fingerprint":"ed7271b877f42120584a52bf235f18fb"}],"providerRoutines":[],"canonicalRelations":[{"rls":true,"kind":"r","owner":"postgres","forceRls":false,"relation":"admin_users","aclFingerprint":"e4425b6978962d6aa486d041d6e0fa5c","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"postgres","forceRls":true,"relation":"auth_sessions","aclFingerprint":"e8b2c254df480272a22dcb15e5499e83","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"postgres","forceRls":true,"relation":"hotels","aclFingerprint":"71f8aec5b382721ff84cabf223d6ef48","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"saas_control_owner","forceRls":true,"relation":"saas_control.admin_grants","aclFingerprint":"6777dad8291f93ea9d0f38b0490db062","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"saas_control_owner","forceRls":true,"relation":"saas_control.audit_events","aclFingerprint":"6777dad8291f93ea9d0f38b0490db062","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"saas_control_owner","forceRls":true,"relation":"saas_control.contracts","aclFingerprint":"6777dad8291f93ea9d0f38b0490db062","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"saas_control_owner","forceRls":true,"relation":"saas_control.invoices","aclFingerprint":"6777dad8291f93ea9d0f38b0490db062","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"saas_control_owner","forceRls":true,"relation":"saas_control.payment_evidence","aclFingerprint":"6777dad8291f93ea9d0f38b0490db062","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"saas_control_owner","forceRls":true,"relation":"saas_control.plan_versions","aclFingerprint":"6777dad8291f93ea9d0f38b0490db062","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"saas_control_owner","forceRls":true,"relation":"saas_control.runtime_config","aclFingerprint":"6777dad8291f93ea9d0f38b0490db062","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"saas_control_owner","forceRls":true,"relation":"saas_control.subscriptions","aclFingerprint":"6777dad8291f93ea9d0f38b0490db062","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"saas_control_owner","forceRls":true,"relation":"saas_control.tenant_lifecycle","aclFingerprint":"6777dad8291f93ea9d0f38b0490db062","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"postgres","forceRls":false,"relation":"tenants","aclFingerprint":"e4425b6978962d6aa486d041d6e0fa5c","rowSecurityActiveForOperator":false}],"operatorRoleAccess":{"ownerSet":false,"ownerUsage":false,"runtimeSet":false,"runtimeUsage":false},"transactionReadOnly":"on","providerNamespacePresent":false}'::jsonb)::jsonb v)q))then raise exception 'TASK8_PROVIDER_INSTALL_BASELINE_DRIFT';end if;
 if to_regnamespace('saas_billing_test')is not null then raise exception 'TASK8_PROVIDER_INSTALL_NAMESPACE_EXISTS';end if;
end $provider_install_guard$;
grant saas_control_owner to "postgres" with admin false,inherit false,set true granted by "postgres";
create schema saas_billing_test;
grant usage,create on schema saas_billing_test to saas_control_owner;
revoke all on schema saas_billing_test from public,anon,authenticated,service_role,app_tenant_runtime;

create table saas_billing_test.settings(
 singleton boolean primary key default true check(singleton),
 enabled boolean not null default false,
 mode text not null default 'test' check(mode='test'),
 production_activation boolean not null default false check(not production_activation)
);
insert into saas_billing_test.settings(singleton)values(true);
create table saas_billing_test.bindings(
 id uuid primary key default gen_random_uuid(),
 account_id text not null check(account_id ~ '^acc_[A-Za-z0-9]{1,100}$'),
 credential_version text not null check(credential_version ~ '^[A-Za-z0-9._-]{1,60}$'),
 mode text not null default 'test' check(mode='test'),
 enabled boolean not null default false,
 created_at timestamptz not null default clock_timestamp(),
 unique(account_id,credential_version),unique(id,account_id)
);
create table saas_billing_test.plan_mappings(
 id uuid primary key default gen_random_uuid(),
 binding_id uuid not null references saas_billing_test.bindings(id),
 plan_version_id uuid not null,
 provider_plan_id text not null check(provider_plan_id ~ '^plan_[A-Za-z0-9]{1,100}$'),
 total_count integer not null check(total_count between 1 and 1000),
 created_at timestamptz not null default clock_timestamp(),
 unique(binding_id,provider_plan_id), unique(id,binding_id)
);
create table saas_billing_test.proofs(
 token_digest text primary key check(token_digest ~ '^[a-f0-9]{64}$'),
 session_id uuid not null references public.auth_sessions(id),
 session_version bigint not null check(session_version>0),
 operation text not null check(operation in('initiate','cancel')),
 payload_digest text not null check(payload_digest ~ '^[a-f0-9]{64}$'),
 expires_at timestamptz not null,
 consumed_at timestamptz
);
create table saas_billing_test.intents(
 id uuid primary key default gen_random_uuid(),
 tenant_id uuid not null,
 contract_id uuid not null,
 plan_mapping_id uuid not null references saas_billing_test.plan_mappings(id),
 binding_id uuid not null references saas_billing_test.bindings(id),
 account_id text not null,
 operation text not null check(operation in('initiate','cancel')),
 target_intent_id uuid,
 actor_id bigint not null references public.admin_users(id),
 idempotency_key text not null check(idempotency_key ~ '^[A-Za-z0-9._:-]{8,120}$'),
 payload_digest text not null check(payload_digest ~ '^[a-f0-9]{64}$'),
 terms jsonb not null check(jsonb_typeof(terms)='object' and octet_length(terms::text)<=16000),
 justification text not null check(length(btrim(justification))between 8 and 500),
 terms_digest text not null check(terms_digest ~ '^[a-f0-9]{64}$'),
 total_count integer not null check(total_count between 1 and 1000),
 state text not null default 'ready' check(state in('ready','dispatching','bound','unknown','rejected')),
 provider_subscription_id text check(provider_subscription_id ~ '^sub_[A-Za-z0-9]{1,100}$'),
 fence uuid,
 lease_until timestamptz,
 created_at timestamptz not null default clock_timestamp(),
 updated_at timestamptz not null default clock_timestamp(),
 unique(actor_id,idempotency_key),unique(tenant_id,id),
 foreign key(binding_id,account_id)references saas_billing_test.bindings(id,account_id),
 
 foreign key(tenant_id,target_intent_id)references saas_billing_test.intents(tenant_id,id),
 foreign key(plan_mapping_id,binding_id)references saas_billing_test.plan_mappings(id,binding_id),
 check((operation='initiate'and target_intent_id is null)or(operation='cancel'and target_intent_id is not null))
);
create unique index provider_test_subscription_binding on saas_billing_test.intents(account_id,provider_subscription_id)
 where operation='initiate' and provider_subscription_id is not null;
create unique index provider_test_single_initiation on saas_billing_test.intents(tenant_id,contract_id)
 where operation='initiate' and state<>'rejected';
create table saas_billing_test.inbox(
 id uuid primary key default gen_random_uuid(),
 binding_id uuid not null references saas_billing_test.bindings(id),
 account_id text not null,
 provider_event_id text not null check(provider_event_id ~ '^[A-Za-z0-9_-]{1,120}$'),
 body_digest text not null check(body_digest ~ '^[a-f0-9]{64}$'),
 normalized_event jsonb not null check(jsonb_typeof(normalized_event)='object' and octet_length(normalized_event::text)<=16000),
 event_type text not null,
 intent_id uuid references saas_billing_test.intents(id),
 provider_subscription_id text not null check(provider_subscription_id ~ '^sub_[A-Za-z0-9]{1,100}$'),
 provider_payment_id text check(provider_payment_id ~ '^pay_[A-Za-z0-9]{1,100}$'),
 state text not null check(state in('pending','processing','reconciled','quarantine','ignored')),
 fence uuid,
 lease_until timestamptz,
 attempts integer not null default 0 check(attempts between 0 and 5),
 reason_code text check(reason_code ~ '^TASK8_PROVIDER_[A-Z_]{1,80}$'),
 created_at timestamptz not null default clock_timestamp(),
 updated_at timestamptz not null default clock_timestamp(),
 foreign key(binding_id,account_id)references saas_billing_test.bindings(id,account_id),
 unique(account_id,provider_event_id)
);
create table saas_billing_test.evidence(
 id uuid primary key default gen_random_uuid(),
 inbox_id uuid not null unique references saas_billing_test.inbox(id),
 binding_id uuid not null references saas_billing_test.bindings(id),
 account_id text not null,
 intent_id uuid not null references saas_billing_test.intents(id),
 provider_subscription_id text not null,
 provider_payment_id text,
 provider_invoice_id text,
 amount_minor bigint,
 currency text,
 captured boolean not null,
 evidence_digest text not null check(evidence_digest ~ '^[a-f0-9]{64}$'),
 canonical_invoice_id uuid,
 projected boolean not null default false check(not projected),
 created_at timestamptz not null default clock_timestamp(),
 foreign key(binding_id,account_id)references saas_billing_test.bindings(id,account_id),
 check(canonical_invoice_id is null),
 check(not captured or (provider_payment_id is not null and provider_invoice_id is not null and amount_minor>0 and currency='INR'))
);
create unique index provider_test_single_payment_evidence on saas_billing_test.evidence(account_id,provider_payment_id)where captured;
create table saas_billing_test.audit(
 id uuid primary key default gen_random_uuid(),
 intent_id uuid references saas_billing_test.intents(id),
 inbox_id uuid references saas_billing_test.inbox(id),
 action text not null check(action in('intent.ready','dispatch.claim','dispatch.bound','dispatch.unknown','dispatch.rejected',
  'inbox.received','inbox.quarantine','reconcile.claim','reconcile.reconciled','reconcile.quarantine','reconcile.ignored','reconcile.retry')),
 actor_id bigint references public.admin_users(id),
 created_at timestamptz not null default clock_timestamp()
);

create function saas_billing_test.fail(p_code text)returns void language plpgsql
set search_path=pg_catalog as $$begin raise exception using message=p_code,errcode='P0001';end$$;
create function saas_billing_test.shape(p_value jsonb,p_required text[],p_optional text[] default array[]::text[])returns void language plpgsql
set search_path=pg_catalog as $$begin
 if p_value is null or jsonb_typeof(p_value)<>'object' or octet_length(p_value::text)>16000
 or exists(select from unnest(p_required)k where not p_value?k)
 or exists(select from jsonb_object_keys(p_value)k where not k=any(p_required||p_optional))
 then perform saas_billing_test.fail('TASK8_PROVIDER_INVALID_FIELDS');end if;
end$$;
create function saas_billing_test.gate()returns void language plpgsql
set search_path=pg_catalog as $$begin
 if not exists(select from saas_billing_test.settings where singleton and enabled and mode='test'and not production_activation)
 or not exists(select from saas_control.runtime_config where singleton and enabled and not production_activation and provider_mode='mock_test')
 then perform saas_billing_test.fail('TASK8_PROVIDER_DISABLED');end if;
end$$;
create function saas_billing_test.valid_subscription(p_value jsonb)returns void language plpgsql
set search_path=pg_catalog as $$begin
 perform saas_billing_test.shape(p_value,array['id','planId','status','totalCount','paidCount','quantity','currentStart','currentEnd','startAt','endedAt','attemptId'],array['entity']);
 if exists(select from unnest(array['id','planId','status','totalCount','paidCount','quantity'])k where p_value->>k is null)
 or exists(select from unnest(array['totalCount','paidCount','quantity'])k where jsonb_typeof(p_value->k)<>'number')
 or p_value->>'id' !~ '^sub_[A-Za-z0-9]{1,100}$'or p_value->>'planId' !~ '^plan_[A-Za-z0-9]{1,100}$'
 or p_value->>'status'not in('created','authenticated','active','pending','halted','cancelled','completed','expired','paused','resumed')
 or p_value->>'totalCount'!~'^[1-9][0-9]{0,3}$'or(p_value->>'totalCount')::integer>1000
 or p_value->>'paidCount'!~'^[0-9]{1,4}$'or(p_value->>'paidCount')::integer>(p_value->>'totalCount')::integer
 or p_value->>'quantity'<>'1'
 or exists(select from unnest(array['currentStart','currentEnd','startAt','endedAt'])k
    where p_value->k<>'null'::jsonb and(jsonb_typeof(p_value->k)<>'number'or p_value->>k!~'^[0-9]{1,12}$'))
 or(p_value->'attemptId'<>'null'::jsonb and(jsonb_typeof(p_value->'attemptId')<>'string'
    or p_value->>'attemptId'!~'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$'))
 or(p_value?'entity'and p_value->>'entity'is distinct from'subscription')
 then perform saas_billing_test.fail('TASK8_PROVIDER_SUBSCRIPTION_INVALID');end if;
end$$;
create function saas_billing_test.valid_payment(p_value jsonb)returns void language plpgsql
set search_path=pg_catalog as $$begin
 perform saas_billing_test.shape(p_value,array['id','invoiceId','amountMinor','currency','status','captured','amountRefunded'],array['entity']);
 if exists(select from unnest(array['id','amountMinor','currency','status','captured','amountRefunded'])k where p_value->>k is null)
 or exists(select from unnest(array['amountMinor','amountRefunded'])k where jsonb_typeof(p_value->k)<>'number')
 or jsonb_typeof(p_value->'captured')<>'boolean'
 or p_value->>'id'!~'^pay_[A-Za-z0-9]{1,100}$'or(p_value->>'invoiceId'is not null and p_value->>'invoiceId'!~'^inv_[A-Za-z0-9]{1,100}$')
 or p_value->>'amountMinor'!~'^[0-9]{1,13}$'or p_value->>'currency'<>'INR'
 or p_value->>'status'not in('created','authorized','captured','refunded','failed')
 or p_value->>'captured'not in('true','false')or p_value->>'amountRefunded'!~'^[0-9]{1,13}$'
 or(p_value->>'amountRefunded')::numeric>(p_value->>'amountMinor')::numeric
 or(p_value?'entity'and p_value->>'entity'is distinct from'payment')
 then perform saas_billing_test.fail('TASK8_PROVIDER_PAYMENT_INVALID');end if;
end$$;
create function saas_billing_test.issue_stepup(p_session uuid,p_version bigint,p_operation text,p_payload jsonb)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_actor bigint;v_token text;v_until timestamptz;
begin
 perform saas_billing_test.gate();
 if p_operation is null or p_operation not in('initiate','cancel')then perform saas_billing_test.fail('TASK8_PROVIDER_OPERATION_INVALID');end if;
 perform saas_billing_test.shape(p_payload,array['tenantId','reason'],case when p_operation='initiate'then array['contractId','planMappingId','totalCount']else array['intentId']end);
 v_actor:=saas_control.authorize(p_session,p_version,'provider_test.'||p_operation,(p_payload->>'tenantId')::uuid);
 v_token:=encode(sha256(convert_to(gen_random_uuid()::text||gen_random_uuid()::text,'UTF8')),'hex');
 v_until:=clock_timestamp()+interval'5 minutes';
 insert into saas_billing_test.proofs values(encode(sha256(convert_to(v_token,'UTF8')),'hex'),p_session,p_version,p_operation,saas_control.digest(p_payload),v_until,null);
 return jsonb_build_object('token',v_token,'expiresAt',v_until);
end$$;
create function saas_billing_test.admin(p_session uuid,p_version bigint,p_operation text,p_payload jsonb,p_key text,p_proof text)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_actor bigint;v_tenant uuid;v_intent saas_billing_test.intents;v_target saas_billing_test.intents;
 v_mapping saas_billing_test.plan_mappings;v_contract saas_control.contracts;v_plan saas_control.plan_versions;v_terms jsonb;v_digest text;
begin
 perform saas_billing_test.gate();
 if p_operation is null or p_operation not in('initiate','cancel')then perform saas_billing_test.fail('TASK8_PROVIDER_OPERATION_INVALID');end if;
 perform saas_billing_test.shape(p_payload,case when p_operation='initiate'then array['tenantId','contractId','planMappingId','totalCount','reason']else array['tenantId','intentId','reason']end);
 if p_key is null or p_key!~'^[A-Za-z0-9._:-]{8,120}$'or p_payload->>'reason'is null or length(btrim(p_payload->>'reason'))not between 8 and 500 then perform saas_billing_test.fail('TASK8_PROVIDER_REQUEST_INVALID');end if;
 v_tenant:=(p_payload->>'tenantId')::uuid;
 v_actor:=saas_control.authorize(p_session,p_version,'provider_test.'||p_operation,v_tenant);
 v_digest:=saas_control.digest(p_payload);
 perform pg_advisory_xact_lock(hashtextextended('task8-provider-intent:'||v_actor::text||':'||p_key,0));
 select * into v_intent from saas_billing_test.intents where actor_id=v_actor and idempotency_key=p_key;
 if found then
  if v_intent.payload_digest<>v_digest or v_intent.operation<>p_operation then perform saas_billing_test.fail('TASK8_PROVIDER_IDEMPOTENCY_CONFLICT');end if;
  return jsonb_build_object('intentId',v_intent.id,'state',v_intent.state,'duplicate',true);
 end if;
 update saas_billing_test.proofs set consumed_at=clock_timestamp()
 where token_digest=encode(sha256(convert_to(coalesce(p_proof,''),'UTF8')),'hex')and session_id=p_session and session_version=p_version
 and operation=p_operation and payload_digest=v_digest and consumed_at is null and expires_at>clock_timestamp();
 if not found then perform saas_billing_test.fail('TASK8_PROVIDER_STEPUP_INVALID');end if;
 if p_operation='initiate'then
  perform 1 from saas_control.tenant_lifecycle where tenant_id=v_tenant for update;
  select * into v_contract from saas_control.contracts where id=(p_payload->>'contractId')::uuid and tenant_id=v_tenant and mode='paid';
  if not found then perform saas_billing_test.fail('TASK8_PROVIDER_CONTRACT_MISMATCH');end if;
  if not exists(select from saas_control.subscriptions where tenant_id=v_tenant and contract_id=v_contract.id and cancelled_at is null)
  then perform saas_billing_test.fail('TASK8_PROVIDER_CONTRACT_MISMATCH');end if;
  perform pg_advisory_xact_lock(hashtextextended('task8-provider-contract:'||v_tenant::text||':'||v_contract.id::text,0));
  if exists(select from saas_billing_test.intents where tenant_id=v_tenant and contract_id=v_contract.id and operation='initiate'and state<>'rejected')
  then perform saas_billing_test.fail('TASK8_PROVIDER_INITIATION_EXISTS');end if;
  select * into v_mapping from saas_billing_test.plan_mappings where id=(p_payload->>'planMappingId')::uuid and plan_version_id=v_contract.plan_version_id;
  if not found then perform saas_billing_test.fail('TASK8_PROVIDER_PLAN_MAPPING_MISMATCH');end if;
  select * into v_plan from saas_control.plan_versions where id=v_mapping.plan_version_id and retired_at is null and tax_reviewed;
  if not found or v_contract.snapshot is distinct from saas_control.plan_projection(v_plan)
   or p_payload->>'totalCount'is null or jsonb_typeof(p_payload->'totalCount')<>'number'
   or p_payload->>'totalCount'!~'^[1-9][0-9]{0,3}$'or(p_payload->>'totalCount')::integer<>v_mapping.total_count
   or(v_plan.billing_interval='year'and v_mapping.total_count>100)
   or v_plan.amount_minor+floor((v_plan.amount_minor::numeric*v_plan.tax_bps+5000)/10000)::bigint not between 100 and 4294967295
   then perform saas_billing_test.fail('TASK8_PROVIDER_TERMS_MISMATCH');end if;
  v_terms:=v_contract.snapshot||jsonb_build_object('totalCount',v_mapping.total_count,'quantity',1,
   'totalMinor',v_plan.amount_minor+floor((v_plan.amount_minor::numeric*v_plan.tax_bps+5000)/10000)::bigint);
 else
  select * into v_target from saas_billing_test.intents where id=(p_payload->>'intentId')::uuid and tenant_id=v_tenant and operation='initiate'and state='bound';
  if not found then perform saas_billing_test.fail('TASK8_PROVIDER_SUBSCRIPTION_NOT_BOUND');end if;
  select * into v_mapping from saas_billing_test.plan_mappings where id=v_target.plan_mapping_id;
  v_contract.id:=v_target.contract_id;v_terms:=v_target.terms;
 end if;
 if not exists(select from saas_billing_test.bindings where id=v_mapping.binding_id and enabled and mode='test')then perform saas_billing_test.fail('TASK8_PROVIDER_BINDING_DISABLED');end if;
 insert into saas_billing_test.intents(tenant_id,contract_id,plan_mapping_id,binding_id,account_id,operation,target_intent_id,actor_id,idempotency_key,payload_digest,terms,justification,terms_digest,total_count,provider_subscription_id)
 values(v_tenant,v_contract.id,v_mapping.id,v_mapping.binding_id,(select account_id from saas_billing_test.bindings where id=v_mapping.binding_id),p_operation,v_target.id,v_actor,p_key,v_digest,v_terms,p_payload->>'reason',saas_control.digest(v_terms),v_mapping.total_count,v_target.provider_subscription_id)returning * into v_intent;
 insert into saas_billing_test.audit(intent_id,action,actor_id)values(v_intent.id,'intent.ready',v_actor);
 return jsonb_build_object('intentId',v_intent.id,'state',v_intent.state,'duplicate',false);
end$$;

create function saas_billing_test.dispatch_claim(p_intent uuid)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_i saas_billing_test.intents;v_b saas_billing_test.bindings;v_m saas_billing_test.plan_mappings;
begin
 perform saas_billing_test.gate();select * into v_i from saas_billing_test.intents where id=p_intent for update;
 if not found then perform saas_billing_test.fail('TASK8_PROVIDER_INTENT_NOT_FOUND');end if;
 select * into v_b from saas_billing_test.bindings where id=v_i.binding_id and enabled;
 if not found then perform saas_billing_test.fail('TASK8_PROVIDER_BINDING_DISABLED');end if;
 if v_i.state='dispatching'and v_i.lease_until<=clock_timestamp()then
  update saas_billing_test.intents set state='unknown',fence=null,lease_until=null,updated_at=clock_timestamp()where id=p_intent;
  insert into saas_billing_test.audit(intent_id,action)values(p_intent,'dispatch.unknown');
  return jsonb_build_object('intentId',p_intent,'state','unknown');
 elsif v_i.state<>'ready'then return jsonb_build_object('intentId',p_intent,'state',v_i.state);end if;
 if v_i.operation='initiate'then
  perform 1 from saas_control.tenant_lifecycle where tenant_id=v_i.tenant_id for update;
  if not exists(select from saas_control.subscriptions where tenant_id=v_i.tenant_id and contract_id=v_i.contract_id
    and cancelled_at is null and status not in('cancelled','suspended'))
  then perform saas_billing_test.fail('TASK8_PROVIDER_CURRENT_CONTRACT_REQUIRED');end if;
 end if;
 select * into v_m from saas_billing_test.plan_mappings where id=v_i.plan_mapping_id;
 update saas_billing_test.intents set state='dispatching',fence=gen_random_uuid(),lease_until=clock_timestamp()+interval'30 seconds',updated_at=clock_timestamp()where id=p_intent returning * into v_i;
 insert into saas_billing_test.audit(intent_id,action)values(p_intent,'dispatch.claim');
 return jsonb_build_object('intentId',v_i.id,'fence',v_i.fence,'state',v_i.state,'operation',v_i.operation,
  'accountId',v_b.account_id,'credentialVersion',v_b.credential_version,'providerPlanId',v_m.provider_plan_id,
  'providerSubscriptionId',v_i.provider_subscription_id,'totalCount',v_i.total_count,'amountMinor',v_i.terms->'totalMinor',
  'currency',v_i.terms->'currency','billingInterval',v_i.terms->'interval','termsDigest',v_i.terms_digest);
end$$;
create function saas_billing_test.dispatch_finish(p_intent uuid,p_fence uuid,p_status text,p_evidence jsonb)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_i saas_billing_test.intents;v_m saas_billing_test.plan_mappings;v_target saas_billing_test.intents;
begin
 perform saas_billing_test.gate();select * into v_i from saas_billing_test.intents where id=p_intent for update;
 if not found or v_i.state<>'dispatching'or v_i.fence is distinct from p_fence or v_i.lease_until<=clock_timestamp()then perform saas_billing_test.fail('TASK8_PROVIDER_LEASE_STALE');end if;
 if not exists(select from saas_billing_test.bindings where id=v_i.binding_id and enabled)then perform saas_billing_test.fail('TASK8_PROVIDER_BINDING_DISABLED');end if;
 if p_status is null or p_status not in('bound','unknown','rejected')then perform saas_billing_test.fail('TASK8_PROVIDER_STATE_INVALID');end if;
 if p_status='bound'then
  perform saas_billing_test.valid_subscription(p_evidence);select * into v_m from saas_billing_test.plan_mappings where id=v_i.plan_mapping_id;
  if p_evidence->>'planId'<>v_m.provider_plan_id or(p_evidence->>'totalCount')::integer<>v_i.total_count
  then perform saas_billing_test.fail('TASK8_PROVIDER_ENTITY_MISMATCH');end if;
  if v_i.operation='initiate'then
   if p_evidence->>'attemptId'is distinct from v_i.id::text then perform saas_billing_test.fail('TASK8_PROVIDER_ATTEMPT_MISMATCH');end if;
  else
   select * into v_target from saas_billing_test.intents where id=v_i.target_intent_id;
   if p_evidence->>'id'is distinct from v_i.provider_subscription_id or p_evidence->>'attemptId'is distinct from v_target.id::text
   then perform saas_billing_test.fail('TASK8_PROVIDER_ENTITY_MISMATCH');end if;
  end if;
 else
  perform saas_billing_test.shape(p_evidence,array['code']);
  if p_evidence->>'code'is null or p_evidence->>'code'!~'^TASK8_PROVIDER_[A-Z_]{1,80}$'then perform saas_billing_test.fail('TASK8_PROVIDER_EVIDENCE_INVALID');end if;
 end if;
 update saas_billing_test.intents set state=p_status,provider_subscription_id=case when p_status='bound'then p_evidence->>'id'else provider_subscription_id end,
  fence=null,lease_until=null,updated_at=clock_timestamp()where id=p_intent;
 insert into saas_billing_test.audit(intent_id,action)values(p_intent,'dispatch.'||p_status);
 return jsonb_build_object('intentId',p_intent,'state',p_status);
end$$;

create function saas_billing_test.ingest(p_account text,p_version text,p_event text,p_digest text,p_normalized jsonb)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_b saas_billing_test.bindings;v_e saas_billing_test.inbox;v_i saas_billing_test.intents;v_state text;
begin
 perform saas_billing_test.gate();
 select * into v_b from saas_billing_test.bindings where account_id=p_account and credential_version=p_version and enabled and mode='test';
 if not found then perform saas_billing_test.fail('TASK8_PROVIDER_BINDING_DISABLED');end if;
 if p_event is null or p_event!~'^[A-Za-z0-9_-]{1,120}$'or p_digest is null or p_digest!~'^[a-f0-9]{64}$'then perform saas_billing_test.fail('TASK8_PROVIDER_EVENT_INVALID');end if;
 perform saas_billing_test.shape(p_normalized,array['eventId','event','accountId','createdAt','bodyDigest','subscription','payment']);
 perform saas_billing_test.valid_subscription(p_normalized->'subscription');
 if p_normalized->'payment'<>'null'::jsonb then perform saas_billing_test.valid_payment(p_normalized->'payment');end if;
 if p_normalized->>'eventId'is distinct from p_event or p_normalized->>'accountId'is distinct from p_account or p_normalized->>'bodyDigest'is distinct from p_digest
 or p_normalized->>'event'is null or p_normalized->>'event'not in('subscription.authenticated','subscription.activated','subscription.charged','subscription.completed','subscription.updated','subscription.pending','subscription.halted','subscription.cancelled','subscription.paused','subscription.resumed')
 or p_normalized->>'createdAt'is null or jsonb_typeof(p_normalized->'createdAt')<>'number'or p_normalized->>'createdAt'!~'^[0-9]{1,12}$' then perform saas_billing_test.fail('TASK8_PROVIDER_EVENT_INVALID');end if;
 perform pg_advisory_xact_lock(hashtextextended('task8-provider-inbox:'||v_b.account_id||':'||p_event,0));
 select * into v_e from saas_billing_test.inbox where account_id=v_b.account_id and provider_event_id=p_event;
 if found then
  if v_e.body_digest<>p_digest or v_e.normalized_event is distinct from p_normalized then perform saas_billing_test.fail('TASK8_PROVIDER_EVENT_CONFLICT');end if;
  return jsonb_build_object('eventId',v_e.id,'state',v_e.state,'duplicate',true);
 end if;
 select * into v_i from saas_billing_test.intents where account_id=v_b.account_id and operation='initiate'and state='bound'and provider_subscription_id=p_normalized#>>'{subscription,id}';
 v_state:=case when found then'pending'else'quarantine'end;
 insert into saas_billing_test.inbox(binding_id,account_id,provider_event_id,body_digest,normalized_event,event_type,intent_id,provider_subscription_id,provider_payment_id,state,reason_code)
 values(v_b.id,v_b.account_id,p_event,p_digest,p_normalized,p_normalized->>'event',v_i.id,p_normalized#>>'{subscription,id}',p_normalized#>>'{payment,id}',v_state,
  case when v_state='quarantine'then'TASK8_PROVIDER_SUBSCRIPTION_NOT_BOUND'else null end)returning * into v_e;
 insert into saas_billing_test.audit(inbox_id,action)values(v_e.id,case when v_state='pending'then'inbox.received'else'inbox.quarantine'end);
 return jsonb_build_object('eventId',v_e.id,'state',v_e.state,'duplicate',false);
end$$;
create function saas_billing_test.reconcile_claim(p_event uuid)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_e saas_billing_test.inbox;v_i saas_billing_test.intents;v_b saas_billing_test.bindings;v_m saas_billing_test.plan_mappings;
begin
 perform saas_billing_test.gate();select * into v_e from saas_billing_test.inbox where id=p_event for update;
 if not found then perform saas_billing_test.fail('TASK8_PROVIDER_EVENT_NOT_FOUND');end if;
 if v_e.state not in('pending','processing')or(v_e.lease_until>clock_timestamp())then return jsonb_build_object('eventId',p_event,'state',v_e.state);end if;
 if v_e.attempts>=5 then
  update saas_billing_test.inbox set state='quarantine',fence=null,lease_until=null,reason_code='TASK8_PROVIDER_RECONCILE_LIMIT',updated_at=clock_timestamp()where id=p_event;
  insert into saas_billing_test.audit(inbox_id,action)values(p_event,'reconcile.quarantine');return jsonb_build_object('eventId',p_event,'state','quarantine');
 end if;
 select * into v_i from saas_billing_test.intents where id=v_e.intent_id and account_id=v_e.account_id and operation='initiate'and state='bound';
 if not found then perform saas_billing_test.fail('TASK8_PROVIDER_SUBSCRIPTION_NOT_BOUND');end if;
 select * into v_b from saas_billing_test.bindings where id=v_i.binding_id and enabled;
 if not found then perform saas_billing_test.fail('TASK8_PROVIDER_BINDING_DISABLED');end if;
 select * into v_m from saas_billing_test.plan_mappings where id=v_i.plan_mapping_id;
 update saas_billing_test.inbox set state='processing',fence=gen_random_uuid(),lease_until=clock_timestamp()+interval'30 seconds',attempts=attempts+1,updated_at=clock_timestamp()where id=p_event returning * into v_e;
 insert into saas_billing_test.audit(inbox_id,action)values(p_event,'reconcile.claim');
 return jsonb_build_object('eventId',v_e.id,'fence',v_e.fence,'state',v_e.state,'eventType',v_e.event_type,
 'providerEventId',v_e.provider_event_id,'providerSubscriptionId',v_e.provider_subscription_id,'providerPaymentId',v_e.provider_payment_id,
 'providerPlanId',v_m.provider_plan_id,'totalCount',v_i.total_count,'amountMinor',v_i.terms->'totalMinor','currency',v_i.terms->'currency',
 'billingInterval',v_i.terms->'interval','termsDigest',v_i.terms_digest,'accountId',v_b.account_id,'credentialVersion',v_b.credential_version,'intentId',v_i.id);
end$$;
create function saas_billing_test.reconcile_finish(p_event uuid,p_fence uuid,p_status text,p_evidence jsonb)returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare v_e saas_billing_test.inbox;v_i saas_billing_test.intents;v_m saas_billing_test.plan_mappings;v_s jsonb;v_p jsonb;v_pay jsonb;v_inv jsonb;v_captured boolean:=false;v_old saas_billing_test.evidence;
begin
 perform saas_billing_test.gate();select * into v_e from saas_billing_test.inbox where id=p_event for update;
 if not found or v_e.state<>'processing'or v_e.fence is distinct from p_fence or v_e.lease_until<=clock_timestamp()then perform saas_billing_test.fail('TASK8_PROVIDER_LEASE_STALE');end if;
 if not exists(select from saas_billing_test.bindings where id=v_e.binding_id and enabled)then perform saas_billing_test.fail('TASK8_PROVIDER_BINDING_DISABLED');end if;
 if p_status is null or p_status not in('reconciled','quarantine','ignored','retry')then perform saas_billing_test.fail('TASK8_PROVIDER_STATE_INVALID');end if;
 if p_status='reconciled'then
  perform saas_billing_test.shape(p_evidence,array['subscription','plan','payment','invoice']);
  v_s:=p_evidence->'subscription';v_p:=p_evidence->'plan';v_pay:=p_evidence->'payment';v_inv:=p_evidence->'invoice';
  perform saas_billing_test.valid_subscription(v_s);
  perform saas_billing_test.shape(v_p,array['id','name','amountMinor','currency','interval','billingInterval'],array['entity','attemptId']);
  select * into v_i from saas_billing_test.intents where id=v_e.intent_id and account_id=v_e.account_id and operation='initiate'and state='bound';
  select * into v_m from saas_billing_test.plan_mappings where id=v_i.plan_mapping_id;
  if v_s->>'id'is distinct from v_e.provider_subscription_id or v_s->>'planId'is distinct from v_m.provider_plan_id
   or v_s->>'attemptId'is distinct from v_i.id::text or(v_s->>'totalCount')::integer<>v_i.total_count
   or v_p->>'id'is distinct from v_m.provider_plan_id or v_p->>'amountMinor'is distinct from v_i.terms->>'totalMinor'
   or v_p->>'currency'is distinct from v_i.terms->>'currency' or v_p->>'interval'is distinct from v_i.terms->>'interval' or v_p->>'billingInterval'is distinct from'1'
   or jsonb_typeof(v_p->'name')is distinct from'string' or length(v_p->>'name')>250 or v_p->>'name'~'[[:cntrl:]]'
   or exists(select from unnest(array['amountMinor','billingInterval'])k where jsonb_typeof(v_p->k)<>'number')
   or(v_p?'entity'and v_p->>'entity'is distinct from'plan')
   or(v_p?'attemptId'and v_p->'attemptId'<>'null'::jsonb and(v_p->>'attemptId'!~'^[0-9a-fA-F-]{36}$'or jsonb_typeof(v_p->'attemptId')<>'string'))
  then perform saas_billing_test.fail('TASK8_PROVIDER_ENTITY_MISMATCH');end if;
  if v_e.event_type='subscription.charged'then
   perform saas_billing_test.valid_payment(v_pay);
   perform saas_billing_test.shape(v_inv,array['id','subscriptionId','paymentId','status','amountMinor','amountPaidMinor','currency','billingStart','billingEnd'],array['entity']);
   if v_pay->>'id'is distinct from v_e.provider_payment_id or v_pay->>'status'<>'captured'or v_pay->>'captured'<>'true'or v_pay->>'amountRefunded'<>'0'
   or v_pay->>'amountMinor'is distinct from v_i.terms->>'totalMinor' or v_pay->>'currency'is distinct from v_i.terms->>'currency'
   or v_pay->>'invoiceId'is null or v_inv->>'id'is distinct from v_pay->>'invoiceId'
   or v_inv->>'subscriptionId'is distinct from v_e.provider_subscription_id or v_inv->>'paymentId'is distinct from v_pay->>'id'
   or v_inv->>'status'is distinct from'paid'or v_inv->>'amountMinor'is distinct from v_i.terms->>'totalMinor'
   or v_inv->>'amountPaidMinor'is distinct from v_i.terms->>'totalMinor'or v_inv->>'currency'is distinct from v_i.terms->>'currency'
   or v_inv->>'billingStart'is null or v_inv->>'billingEnd'is null
   or exists(select from unnest(array['amountMinor','amountPaidMinor','billingStart','billingEnd'])k where jsonb_typeof(v_inv->k)<>'number')
   or(v_inv?'entity'and v_inv->>'entity'is distinct from'invoice')
   or v_inv->>'billingStart'!~'^[0-9]{1,12}$'or v_inv->>'billingEnd'!~'^[0-9]{1,12}$'
   or(v_inv->>'billingEnd')::bigint<=(v_inv->>'billingStart')::bigint
   then perform saas_billing_test.fail('TASK8_PROVIDER_CAPTURE_MISMATCH');end if;
   v_captured:=true;
  elsif v_pay<>'null'::jsonb or v_inv<>'null'::jsonb then perform saas_billing_test.fail('TASK8_PROVIDER_METADATA_ONLY_EVENT_REQUIRED');end if;
  -- Different replay headers cannot make a second charge record for one payment.
  if v_captured then
   perform pg_advisory_xact_lock(hashtextextended('task8-provider-payment:'||v_e.account_id||':'||(v_pay->>'id'),0));
   select * into v_old from saas_billing_test.evidence where account_id=v_e.account_id and provider_payment_id=v_pay->>'id'and captured;
   if found then
    if v_old.intent_id<>v_i.id or v_old.provider_invoice_id is distinct from v_inv->>'id'
     or v_old.amount_minor<>(v_pay->>'amountMinor')::bigint or v_old.currency is distinct from v_pay->>'currency'
    then perform saas_billing_test.fail('TASK8_PROVIDER_CAPTURE_CONFLICT');end if;
    p_status:='ignored';
   end if;
  end if;
  if p_status='reconciled'then
   insert into saas_billing_test.evidence(inbox_id,binding_id,account_id,intent_id,provider_subscription_id,provider_payment_id,provider_invoice_id,amount_minor,currency,captured,evidence_digest)
   values(v_e.id,v_i.binding_id,v_e.account_id,v_i.id,v_e.provider_subscription_id,case when v_captured then v_pay->>'id'end,
    case when v_captured then v_inv->>'id'end,case when v_captured then(v_pay->>'amountMinor')::bigint end,
    case when v_captured then v_pay->>'currency'end,v_captured,saas_control.digest(p_evidence));
  end if;
 else
  perform saas_billing_test.shape(p_evidence,array['code']);
  if p_evidence->>'code'is null or p_evidence->>'code'!~'^TASK8_PROVIDER_[A-Z_]{1,80}$'then perform saas_billing_test.fail('TASK8_PROVIDER_EVIDENCE_INVALID');end if;
 end if;
 if p_status='retry'then
  update saas_billing_test.inbox set state=case when attempts>=5 then'quarantine'else'pending'end,fence=null,
   lease_until=case when attempts>=5 then null else clock_timestamp()+interval'2 seconds'end,
   reason_code=p_evidence->>'code',updated_at=clock_timestamp()where id=p_event returning * into v_e;
  insert into saas_billing_test.audit(inbox_id,action)values(p_event,case when v_e.state='quarantine'then'reconcile.quarantine'else'reconcile.retry'end);
  return jsonb_build_object('eventId',p_event,'state',v_e.state,'providerEvidenceRecorded',false,'canonicalInvoiceProjected',false,'entitlementsChanged',false);
 end if;
 update saas_billing_test.inbox set state=p_status,fence=null,lease_until=null,
  reason_code=case when p_evidence?'code'then p_evidence->>'code'else null end,updated_at=clock_timestamp()where id=p_event;
 insert into saas_billing_test.audit(inbox_id,action)values(p_event,'reconcile.'||p_status);
 return jsonb_build_object('eventId',p_event,'state',p_status,'providerEvidenceRecorded',p_status='reconciled','canonicalInvoiceProjected',false,'entitlementsChanged',false);
end$$;

create function saas_billing_test.immutable()returns trigger language plpgsql set search_path=pg_catalog as $$
begin perform saas_billing_test.fail('TASK8_PROVIDER_IMMUTABLE_RECORD');return null;end$$;
create trigger immutable_provider_audit before update or delete on saas_billing_test.audit for each row execute function saas_billing_test.immutable();
create trigger immutable_provider_evidence before update or delete on saas_billing_test.evidence for each row execute function saas_billing_test.immutable();
create trigger immutable_provider_plan_mapping before update or delete on saas_billing_test.plan_mappings for each row execute function saas_billing_test.immutable();
create function saas_billing_test.intent_immutable_fields()returns trigger language plpgsql set search_path=pg_catalog as $$begin
 if tg_op='DELETE'or(to_jsonb(new)-array['state','provider_subscription_id','fence','lease_until','updated_at'])is distinct from(to_jsonb(old)-array['state','provider_subscription_id','fence','lease_until','updated_at'])
 then perform saas_billing_test.fail('TASK8_PROVIDER_IMMUTABLE_RECORD');end if;return new;end$$;
create trigger immutable_provider_intent before update or delete on saas_billing_test.intents for each row execute function saas_billing_test.intent_immutable_fields();
create function saas_billing_test.binding_immutable_fields()returns trigger language plpgsql set search_path=pg_catalog as $$begin
 if tg_op='DELETE'or(to_jsonb(new)-'enabled')is distinct from(to_jsonb(old)-'enabled')then perform saas_billing_test.fail('TASK8_PROVIDER_IMMUTABLE_RECORD');end if;return new;end$$;
create trigger immutable_provider_binding before update or delete on saas_billing_test.bindings for each row execute function saas_billing_test.binding_immutable_fields();
create function saas_billing_test.inbox_immutable_fields()returns trigger language plpgsql set search_path=pg_catalog as $$begin
 if tg_op='DELETE'or(to_jsonb(new)-array['state','fence','lease_until','attempts','reason_code','updated_at'])is distinct from(to_jsonb(old)-array['state','fence','lease_until','attempts','reason_code','updated_at'])
 then perform saas_billing_test.fail('TASK8_PROVIDER_IMMUTABLE_RECORD');end if;return new;end$$;
create trigger immutable_provider_inbox before update or delete on saas_billing_test.inbox for each row execute function saas_billing_test.inbox_immutable_fields();

do $ownership$
declare r record;a record;
begin
 for r in select c.oid,c.relname from pg_class c where c.relnamespace='saas_billing_test'::regnamespace and c.relkind='r'loop
  for a in select distinct coalesce(g.rolname,'PUBLIC')grantee from pg_class c
   cross join lateral aclexplode(coalesce(c.relacl,acldefault('r',c.relowner)))x left join pg_roles g on g.oid=x.grantee
   where c.oid=r.oid and x.grantee<>c.relowner loop
    execute format('revoke all on table saas_billing_test.%I from %s restrict',r.relname,case when a.grantee='PUBLIC'then'public'else quote_ident(a.grantee)end);
  end loop;
  execute format('alter table saas_billing_test.%I enable row level security',r.relname);
  execute format('alter table saas_billing_test.%I force row level security',r.relname);
  execute format('create policy provider_owner on saas_billing_test.%I to saas_control_owner using(true)with check(true)',r.relname);
  execute format('alter table saas_billing_test.%I owner to saas_control_owner',r.relname);
 end loop;
 for r in select p.oid,p.oid::regprocedure identity from pg_proc p where p.pronamespace='saas_billing_test'::regnamespace loop
  for a in select distinct coalesce(g.rolname,'PUBLIC')grantee from pg_proc p
   cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner)))x left join pg_roles g on g.oid=x.grantee
   where p.oid=r.oid and x.grantee<>p.proowner loop
    execute format('revoke all on function %s from %s restrict',r.identity,case when a.grantee='PUBLIC'then'public'else quote_ident(a.grantee)end);
  end loop;
  execute format('alter function %s owner to saas_control_owner',r.identity);
 end loop;
end $ownership$;
grant usage on schema saas_billing_test to app_tenant_runtime;
set local role saas_control_owner;
alter table saas_billing_test.plan_mappings add constraint plan_mappings_plan_version_id_fkey foreign key(plan_version_id)references saas_control.plan_versions(id);
alter table saas_billing_test.intents add constraint intents_tenant_id_contract_id_fkey foreign key(tenant_id,contract_id)references saas_control.contracts(tenant_id,id);
alter table saas_billing_test.evidence add constraint evidence_canonical_invoice_id_fkey foreign key(canonical_invoice_id)references saas_control.invoices(id);
create function saas_billing_test.installation_state()returns jsonb language plpgsql stable security definer
set search_path=pg_catalog as $installation_state$
begin
 if session_user<>'postgres' or current_database()<>'postgres'
  or not exists(select from pg_roles where rolname=session_user and rolcanlogin and not rolsuper and rolbypassrls)
 then raise exception 'TASK8_PROVIDER_INSTALL_STATE_OPERATOR_REQUIRED';end if;
 return jsonb_build_object('check','TASK8_PROVIDER_TEST_INSTALL_STATE_V1',
  'settings',(select jsonb_build_object('rows',count(*),'enabled',bool_or(enabled),'mode',max(mode),
    'productionActivation',bool_or(production_activation))from saas_billing_test.settings),
  'counts',jsonb_build_object('audit',(select count(*)from saas_billing_test.audit),'bindings',(select count(*)from saas_billing_test.bindings),'evidence',(select count(*)from saas_billing_test.evidence),'inbox',(select count(*)from saas_billing_test.inbox),'intents',(select count(*)from saas_billing_test.intents),'plan_mappings',(select count(*)from saas_billing_test.plan_mappings),'proofs',(select count(*)from saas_billing_test.proofs)),
  'coreFingerprint',md5((select jsonb_build_object(
 'objects',(select jsonb_agg(jsonb_build_object('name',c.relname,'kind',c.relkind,'owner',pg_get_userbyid(c.relowner),
  'rls',c.relrowsecurity,'forceRls',c.relforcerowsecurity,'persistence',c.relpersistence,
  'acl',(select jsonb_agg(jsonb_build_object('grantee',coalesce(r.rolname,'PUBLIC'),'grantor',pg_get_userbyid(a.grantor),
   'privilege',a.privilege_type,'grantable',a.is_grantable)order by coalesce(r.rolname,'PUBLIC'),pg_get_userbyid(a.grantor),a.privilege_type)
   from aclexplode(coalesce(c.relacl,acldefault('r',c.relowner)))a left join pg_roles r on r.oid=a.grantee),
  'columns',(select jsonb_agg(jsonb_build_object('name',a.attname,'type',format_type(a.atttypid,a.atttypmod),
   'notNull',a.attnotnull,'identity',a.attidentity,'generated',a.attgenerated,'acl',a.attacl::text,
   'default',pg_get_expr(d.adbin,d.adrelid))order by a.attnum)from pg_attribute a
   left join pg_attrdef d on d.adrelid=a.attrelid and d.adnum=a.attnum where a.attrelid=c.oid and a.attnum>0 and not a.attisdropped),
  'constraints',(select jsonb_agg(jsonb_build_object('name',x.conname,'type',x.contype,'validated',x.convalidated,
   'definition',pg_get_constraintdef(x.oid,false))order by x.conname)from pg_constraint x where x.conrelid=c.oid),
  'indexes',(select jsonb_agg(jsonb_build_object('definition',pg_get_indexdef(i.indexrelid),'valid',i.indisvalid,'ready',i.indisready)
   order by i.indexrelid::regclass::text)from pg_index i where i.indrelid=c.oid),
  'policies',(select jsonb_agg(jsonb_build_object('name',p.polname,'command',p.polcmd,'permissive',p.polpermissive,
   'roles',(select jsonb_agg(pg_get_userbyid(x)order by pg_get_userbyid(x))from unnest(p.polroles)x),
   'using',pg_get_expr(p.polqual,p.polrelid),'check',pg_get_expr(p.polwithcheck,p.polrelid))order by p.polname)
   from pg_policy p where p.polrelid=c.oid),
  'triggers',(select jsonb_agg(pg_get_triggerdef(t.oid,false)order by t.tgname)from pg_trigger t where t.tgrelid=c.oid and not t.tgisinternal),
  'rules',(select jsonb_agg(pg_get_ruledef(r.oid,false)order by r.rulename)from pg_rewrite r where r.ev_class=c.oid),
  'inheritance',(select count(*)from pg_inherits h where h.inhparent=c.oid or h.inhrelid=c.oid))order by c.relname)
  from pg_class c where c.relnamespace='saas_billing_test'::regnamespace and c.relkind not in('i','I','t')),
 'functions',(select jsonb_agg(jsonb_build_object('name',p.proname,'arguments',pg_get_function_identity_arguments(p.oid),
  'owner',pg_get_userbyid(p.proowner),'definer',p.prosecdef,'config',p.proconfig,'volatility',p.provolatile,
  'fingerprintLf',md5(replace(pg_get_functiondef(p.oid),E'\r\n',E'\n')),
  'acl',(select jsonb_agg(jsonb_build_object('grantee',coalesce(r.rolname,'PUBLIC'),'grantor',pg_get_userbyid(a.grantor),
   'privilege',a.privilege_type,'grantable',a.is_grantable)order by coalesce(r.rolname,'PUBLIC'),pg_get_userbyid(a.grantor),a.privilege_type)
   from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner)))a left join pg_roles r on r.oid=a.grantee))order by p.proname)
  from pg_proc p where p.pronamespace='saas_billing_test'::regnamespace and p.proname<>'installation_state')
 ))::text));
end
$installation_state$;
revoke all on function saas_billing_test.installation_state()from public,anon,authenticated,service_role,app_tenant_runtime;
grant execute on function saas_billing_test.installation_state()to "postgres";

grant execute on function saas_billing_test.issue_stepup(uuid,bigint,text,jsonb),
 saas_billing_test.admin(uuid,bigint,text,jsonb,text,text),saas_billing_test.dispatch_claim(uuid),
 saas_billing_test.dispatch_finish(uuid,uuid,text,jsonb),saas_billing_test.ingest(text,text,text,text,jsonb),
 saas_billing_test.reconcile_claim(uuid),saas_billing_test.reconcile_finish(uuid,uuid,text,jsonb)to app_tenant_runtime;
-- No changes to the original schema, accepted functions, mock ledger or entitlements.
reset role;revoke create on schema saas_billing_test from saas_control_owner;
reset role;revoke saas_control_owner from "postgres" granted by "postgres" restrict;
do $provider_verify$declare v_state jsonb;begin
 if current_user<>'postgres' or session_user<>'postgres' or current_database()<>'postgres'
   or current_setting('server_version_num')::integer/10000<>17
   or not exists(select from pg_roles where rolname='postgres' and rolcanlogin and not rolsuper and rolbypassrls and rolcreaterole)
   then raise exception 'TASK8_PROVIDER_INSTALL_AUTHORITY_MISMATCH';end if;
 if ((select (v - array['capturedAt','transactionReadOnly','providerNamespacePresent','providerObjects','providerRoutines'])
    ||jsonb_build_object('namespaces',(select jsonb_agg(x order by x->>'name')from jsonb_array_elements(v->'namespaces')x
      where x->>'name'<>'saas_billing_test')) from(select (select jsonb_build_object(
  'check', 'TASK8_PROVIDER_TEST_INFRASTRUCTURE_PREFLIGHT_V1',
  'capturedAt', current_timestamp,
  'transactionReadOnly', current_setting('transaction_read_only'),
  'serverMajor', current_setting('server_version_num')::integer / 10000,
  'operator', (select jsonb_build_object('role', current_user, 'sessionRole', session_user,
    'login', rolcanlogin, 'superuser', rolsuper, 'bypassRls', rolbypassrls, 'createRole', rolcreaterole,
    'databaseCreate', has_database_privilege(current_user, current_database(), 'CREATE')) from pg_roles where rolname = current_user),
  'runtimeConfig', (select jsonb_build_object('rows', count(*), 'enabled', bool_or(enabled),
    'productionActivation', bool_or(production_activation), 'providerMode', max(provider_mode)) from saas_control.runtime_config),
  'safetyCounts', jsonb_build_object(
    'adminGrants', (select count(*) from saas_control.admin_grants),
    'managedTenants', (select count(*) from saas_control.tenant_lifecycle),
    'planVersions', (select count(*) from saas_control.plan_versions),
    'contracts', (select count(*) from saas_control.contracts),
    'subscriptions', (select count(*) from saas_control.subscriptions),
    'invoices', (select count(*) from saas_control.invoices),
    'paymentEvidence', (select count(*) from saas_control.payment_evidence)),
  'roles', (select jsonb_agg(jsonb_build_object('name', rolname, 'login', rolcanlogin, 'inherit', rolinherit,
    'superuser', rolsuper, 'bypassRls', rolbypassrls, 'createRole', rolcreaterole, 'createDb', rolcreatedb,
    'replication', rolreplication) order by rolname) from pg_roles
    where rolname in ('saas_control_owner', 'app_tenant_runtime', 'supabase_admin', 'anon', 'authenticated', 'service_role')),
  'memberships', (select coalesce(jsonb_agg(jsonb_build_object('role', r.rolname, 'member', u.rolname,
    'grantor', g.rolname, 'admin', m.admin_option, 'inherit', m.inherit_option, 'set', m.set_option)
    order by r.rolname, u.rolname, g.rolname), '[]'::jsonb)
    from pg_auth_members m join pg_roles r on r.oid = m.roleid join pg_roles u on u.oid = m.member
    join pg_roles g on g.oid = m.grantor
    where r.rolname in ('saas_control_owner', 'app_tenant_runtime') or u.rolname in ('saas_control_owner', 'app_tenant_runtime')),
  'operatorRoleAccess', jsonb_build_object(
    'ownerSet', pg_has_role(current_user, 'saas_control_owner', 'SET'),
    'ownerUsage', pg_has_role(current_user, 'saas_control_owner', 'USAGE'),
    'runtimeSet', pg_has_role(current_user, 'app_tenant_runtime', 'SET'),
    'runtimeUsage', pg_has_role(current_user, 'app_tenant_runtime', 'USAGE')),
  'namespaces', (select jsonb_agg(jsonb_build_object('name', n.nspname, 'owner', r.rolname,
    'aclFingerprint', md5(n.nspacl::text)) order by n.nspname)
    from pg_namespace n join pg_roles r on r.oid = n.nspowner where n.nspname in ('public', 'saas_control', 'saas_billing_test')),
  'providerNamespacePresent', to_regnamespace('saas_billing_test') is not null,
  'providerObjects', (select coalesce(jsonb_agg(jsonb_build_object('name', c.relname, 'kind', c.relkind,
    'owner', r.rolname, 'rls', c.relrowsecurity, 'forceRls', c.relforcerowsecurity) order by c.relname), '[]'::jsonb)
    from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_roles r on r.oid = c.relowner
    where n.nspname = 'saas_billing_test'),
  'providerRoutines', (select coalesce(jsonb_agg(jsonb_build_object('name', p.proname,
    'arguments', pg_get_function_identity_arguments(p.oid), 'owner', r.rolname, 'definer', p.prosecdef,
    'fingerprintLf', md5(replace(pg_get_functiondef(p.oid), E'\r\n', E'\n'))) order by p.proname, p.oid), '[]'::jsonb)
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace join pg_roles r on r.oid = p.proowner
    where n.nspname = 'saas_billing_test' and p.prokind = 'f'),
  'canonicalRelations', (select jsonb_agg(jsonb_build_object('relation', c.oid::regclass::text,
    'owner', r.rolname, 'kind', c.relkind, 'rls', c.relrowsecurity, 'forceRls', c.relforcerowsecurity,
    'aclFingerprint', md5(c.relacl::text), 'rowSecurityActiveForOperator', row_security_active(c.oid)) order by c.oid::regclass::text)
    from pg_class c join pg_roles r on r.oid = c.relowner where c.oid in (
      'public.tenants'::regclass, 'public.hotels'::regclass, 'public.admin_users'::regclass, 'public.auth_sessions'::regclass,
      'saas_control.runtime_config'::regclass, 'saas_control.admin_grants'::regclass, 'saas_control.tenant_lifecycle'::regclass,
      'saas_control.plan_versions'::regclass, 'saas_control.contracts'::regclass, 'saas_control.subscriptions'::regclass,
      'saas_control.invoices'::regclass, 'saas_control.payment_evidence'::regclass, 'saas_control.audit_events'::regclass)),
  'controlRoutines', (select jsonb_agg(jsonb_build_object('name', p.proname,
    'arguments', pg_get_function_identity_arguments(p.oid), 'owner', r.rolname, 'definer', p.prosecdef,
    'fingerprintLf', md5(replace(pg_get_functiondef(p.oid), E'\r\n', E'\n')),
    'aclFingerprint', md5(p.proacl::text)) order by p.proname, p.oid)
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace join pg_roles r on r.oid = p.proowner
    where n.nspname = 'saas_control' and p.prokind = 'f'),
  'ownerDefaultAcls', (select coalesce(jsonb_agg(jsonb_build_object('role', r.rolname,
    'namespace', coalesce(n.nspname, 'GLOBAL'), 'objectType', d.defaclobjtype, 'fingerprint', md5(d.defaclacl::text),
    'grants', (select coalesce(jsonb_agg(jsonb_build_object('grantor', g.rolname,
      'grantee', coalesce(u.rolname, 'PUBLIC'), 'privilege', x.privilege_type, 'grantable', x.is_grantable)
      order by x.grantee, x.grantor, x.privilege_type), '[]'::jsonb)
      from aclexplode(d.defaclacl) x join pg_roles g on g.oid = x.grantor left join pg_roles u on u.oid = x.grantee))
    order by d.defaclnamespace, d.defaclobjtype), '[]'::jsonb)
    from pg_default_acl d join pg_roles r on r.oid = d.defaclrole left join pg_namespace n on n.oid = d.defaclnamespace
    where r.rolname = 'saas_control_owner'),
  'scope', 'CATALOG_METADATA_AND_SEVEN_SAFETY_COUNTS_ONLY'
))::jsonb v)q)) is distinct from ((select (v - array['capturedAt','transactionReadOnly','providerNamespacePresent','providerObjects','providerRoutines'])
    ||jsonb_build_object('namespaces',(select jsonb_agg(x order by x->>'name')from jsonb_array_elements(v->'namespaces')x
      where x->>'name'<>'saas_billing_test')) from(select ('{"check":"TASK8_PROVIDER_TEST_INFRASTRUCTURE_PREFLIGHT_V1","roles":[{"name":"anon","login":false,"inherit":true,"createDb":false,"bypassRls":false,"superuser":false,"createRole":false,"replication":false},{"name":"app_tenant_runtime","login":true,"inherit":false,"createDb":false,"bypassRls":false,"superuser":false,"createRole":false,"replication":false},{"name":"authenticated","login":false,"inherit":true,"createDb":false,"bypassRls":false,"superuser":false,"createRole":false,"replication":false},{"name":"saas_control_owner","login":false,"inherit":false,"createDb":false,"bypassRls":false,"superuser":false,"createRole":false,"replication":false},{"name":"service_role","login":false,"inherit":true,"createDb":false,"bypassRls":true,"superuser":false,"createRole":false,"replication":false},{"name":"supabase_admin","login":true,"inherit":true,"createDb":true,"bypassRls":true,"superuser":true,"createRole":true,"replication":true}],"scope":"CATALOG_METADATA_AND_SEVEN_SAFETY_COUNTS_ONLY","operator":{"role":"postgres","login":true,"bypassRls":true,"superuser":false,"createRole":true,"sessionRole":"postgres","databaseCreate":true},"capturedAt":"2026-11-14T05:25:58.864939+00:00","namespaces":[{"name":"public","owner":"pg_database_owner","aclFingerprint":"f425c6c194f044e98025cceda15aaa66"},{"name":"saas_control","owner":"saas_control_owner","aclFingerprint":"6733db4eafa60f1c585bb2d3abaebc98"}],"memberships":[{"set":false,"role":"app_tenant_runtime","admin":true,"member":"postgres","grantor":"supabase_admin","inherit":false},{"set":false,"role":"saas_control_owner","admin":true,"member":"postgres","grantor":"supabase_admin","inherit":false}],"serverMajor":17,"safetyCounts":{"invoices":0,"contracts":0,"adminGrants":0,"planVersions":0,"subscriptions":0,"managedTenants":0,"paymentEvidence":0},"runtimeConfig":{"rows":1,"enabled":false,"providerMode":"mock_test","productionActivation":false},"controlRoutines":[{"name":"assert_unused_draft","owner":"saas_control_owner","definer":false,"arguments":"tid uuid, pid bigint","fingerprintLf":"9ae932fe0e7fe375aca54cf998d28f36","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"authorize","owner":"saas_control_owner","definer":false,"arguments":"session_uuid uuid, session_version bigint, operation text, tenant_uuid uuid","fingerprintLf":"6c78323fa05cc30f76b7d54f01aaa381","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"can_use","owner":"saas_control_owner","definer":true,"arguments":"session_uuid uuid, session_version bigint, tenant_uuid uuid, property_bigint bigint, capability text, operation text","fingerprintLf":"82edd7411e7e11f6fc9a4a005549b3ff","aclFingerprint":"8e4762dddde844d4e3a92579273aaff9"},{"name":"commercial_window_allowed","owner":"saas_control_owner","definer":false,"arguments":"recorded_status text, period_end timestamp with time zone, grace_end timestamp with time zone, decision_at timestamp with time zone","fingerprintLf":"0c371be5f136c58cac2fa588ce4ef41b","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"consume_stepup","owner":"saas_control_owner","definer":false,"arguments":"session_uuid uuid, session_version bigint, operation text, payload jsonb, token text","fingerprintLf":"391e6fd2895daeb4069726b67106b029","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"digest","owner":"saas_control_owner","definer":false,"arguments":"value jsonb","fingerprintLf":"3e013c8825af4f8fa8f3a04c7488daa4","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"execute","owner":"saas_control_owner","definer":true,"arguments":"session_uuid uuid, session_version bigint, operation text, payload jsonb, idempotency_key text, stepup_token text","fingerprintLf":"a49edfff5c2e96bd5d4c05e080380c12","aclFingerprint":"8e4762dddde844d4e3a92579273aaff9"},{"name":"fail","owner":"saas_control_owner","definer":false,"arguments":"code text","fingerprintLf":"43bdf85c85f6007521a3037b9aacb12c","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"immutable_plan","owner":"saas_control_owner","definer":false,"arguments":"","fingerprintLf":"29cff1daf602deda084839d83e7f31a6","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"immutable_record","owner":"saas_control_owner","definer":false,"arguments":"","fingerprintLf":"c13edcc788e90a5ba9e88c92bf7dc272","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"issue_stepup","owner":"saas_control_owner","definer":true,"arguments":"session_uuid uuid, session_version bigint, operation text, payload jsonb","fingerprintLf":"84fd914dddaf0d5cdd59230ba83964f3","aclFingerprint":"8e4762dddde844d4e3a92579273aaff9"},{"name":"plan_projection","owner":"saas_control_owner","definer":false,"arguments":"p saas_control.plan_versions","fingerprintLf":"5c9a6242f36aefc8bb449cd9b12be0a8","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"readiness","owner":"saas_control_owner","definer":false,"arguments":"tid uuid","fingerprintLf":"a6e678bdf8cce5f8099bef81344cb3f9","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"realize_step","owner":"saas_control_owner","definer":false,"arguments":"tid uuid, pid bigint, step text, value jsonb","fingerprintLf":"d72b558e158d89cdd13cc1cbece4cf75","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"register_owner","owner":"saas_control_owner","definer":true,"arguments":"session_uuid uuid, session_version bigint, tenant_uuid uuid, property_bigint bigint, display_name text, credential_digest text, bcrypt_hash text, idempotency_key text, stepup_token text","fingerprintLf":"5be409da1f0e998dfe6e5f84d97ccd77","aclFingerprint":"8e4762dddde844d4e3a92579273aaff9"},{"name":"resource_quota_guard","owner":"saas_control_owner","definer":true,"arguments":"","fingerprintLf":"d37d61becb1e9aa57d9fb3a566519dca","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"sensitive","owner":"saas_control_owner","definer":false,"arguments":"operation text","fingerprintLf":"13d611fb556a8e2cbaccd00b71babcdd","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"shape","owner":"saas_control_owner","definer":false,"arguments":"value jsonb, required text[], optional text[]","fingerprintLf":"63b59488c16839bad95e76d240fb8872","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"subscription_projection","owner":"saas_control_owner","definer":false,"arguments":"tid uuid","fingerprintLf":"72945ddcfa2258ffce0501615f433e7c","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"tenant_projection","owner":"saas_control_owner","definer":false,"arguments":"l saas_control.tenant_lifecycle","fingerprintLf":"e04d388755455c1dc806866e73a78e64","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"usage","owner":"saas_control_owner","definer":false,"arguments":"tid uuid","fingerprintLf":"2854d5edcf62ece257f98b6edf44db6f","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"validate_step","owner":"saas_control_owner","definer":false,"arguments":"kind text, step text, value jsonb","fingerprintLf":"581595eb711b276c8297226d79cd6536","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"}],"providerObjects":[],"ownerDefaultAcls":[{"role":"saas_control_owner","grants":[{"grantee":"saas_control_owner","grantor":"saas_control_owner","grantable":false,"privilege":"EXECUTE"}],"namespace":"GLOBAL","objectType":"f","fingerprint":"ed7271b877f42120584a52bf235f18fb"}],"providerRoutines":[],"canonicalRelations":[{"rls":true,"kind":"r","owner":"postgres","forceRls":false,"relation":"admin_users","aclFingerprint":"e4425b6978962d6aa486d041d6e0fa5c","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"postgres","forceRls":true,"relation":"auth_sessions","aclFingerprint":"e8b2c254df480272a22dcb15e5499e83","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"postgres","forceRls":true,"relation":"hotels","aclFingerprint":"71f8aec5b382721ff84cabf223d6ef48","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"saas_control_owner","forceRls":true,"relation":"saas_control.admin_grants","aclFingerprint":"6777dad8291f93ea9d0f38b0490db062","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"saas_control_owner","forceRls":true,"relation":"saas_control.audit_events","aclFingerprint":"6777dad8291f93ea9d0f38b0490db062","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"saas_control_owner","forceRls":true,"relation":"saas_control.contracts","aclFingerprint":"6777dad8291f93ea9d0f38b0490db062","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"saas_control_owner","forceRls":true,"relation":"saas_control.invoices","aclFingerprint":"6777dad8291f93ea9d0f38b0490db062","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"saas_control_owner","forceRls":true,"relation":"saas_control.payment_evidence","aclFingerprint":"6777dad8291f93ea9d0f38b0490db062","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"saas_control_owner","forceRls":true,"relation":"saas_control.plan_versions","aclFingerprint":"6777dad8291f93ea9d0f38b0490db062","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"saas_control_owner","forceRls":true,"relation":"saas_control.runtime_config","aclFingerprint":"6777dad8291f93ea9d0f38b0490db062","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"saas_control_owner","forceRls":true,"relation":"saas_control.subscriptions","aclFingerprint":"6777dad8291f93ea9d0f38b0490db062","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"saas_control_owner","forceRls":true,"relation":"saas_control.tenant_lifecycle","aclFingerprint":"6777dad8291f93ea9d0f38b0490db062","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"postgres","forceRls":false,"relation":"tenants","aclFingerprint":"e4425b6978962d6aa486d041d6e0fa5c","rowSecurityActiveForOperator":false}],"operatorRoleAccess":{"ownerSet":false,"ownerUsage":false,"runtimeSet":false,"runtimeUsage":false},"transactionReadOnly":"on","providerNamespacePresent":false}'::jsonb)::jsonb v)q))then raise exception 'TASK8_PROVIDER_INSTALL_BASELINE_DRIFT';end if;
 v_state:=saas_billing_test.installation_state();
 if v_state->'settings' is distinct from '{"rows":1,"enabled":false,"mode":"test","productionActivation":false}'::jsonb
 or exists(select from jsonb_each(v_state->'counts')x where x.value<>'0'::jsonb)
 or v_state->>'coreFingerprint'<>'0c0420fa78edcd5f9efde01d59a5b847'
 then raise exception 'TASK8_PROVIDER_INSTALL_NEW_PROFILE_MISMATCH';end if;
 if (select count(*)from pg_proc where pronamespace='saas_billing_test'::regnamespace)<>17
 or not exists(select from pg_proc p where p.oid='saas_billing_test.installation_state()'::regprocedure
  and p.proowner='saas_control_owner'::regrole and p.prosecdef and p.provolatile='s'
  and p.proconfig=array['search_path=pg_catalog']and md5(replace(p.prosrc,E'\r\n',E'\n'))='cc871325cd0d64fc736dbfeaff9c3d22')
 or exists(select from pg_proc p cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner)))a
   where p.oid='saas_billing_test.installation_state()'::regprocedure
   and(a.grantee not in('saas_control_owner'::regrole,'postgres'::regrole)or a.privilege_type<>'EXECUTE'or a.is_grantable))
 or not has_function_privilege('postgres','saas_billing_test.installation_state()','EXECUTE')
 or (select nspowner from pg_namespace where nspname='saas_billing_test')<>'postgres'::regrole
 or not has_schema_privilege('saas_control_owner','saas_billing_test','USAGE')
 or has_schema_privilege('saas_control_owner','saas_billing_test','CREATE')
 or not has_schema_privilege('app_tenant_runtime','saas_billing_test','USAGE')
 or has_schema_privilege('app_tenant_runtime','saas_billing_test','CREATE')
 or exists(select from pg_namespace n cross join lateral aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner)))a
  where n.nspname='saas_billing_test'and(a.grantee not in('postgres'::regrole,'saas_control_owner'::regrole,'app_tenant_runtime'::regrole)
  or a.grantee<>'postgres'::regrole and a.privilege_type<>'USAGE'or a.is_grantable))
 then raise exception 'TASK8_PROVIDER_INSTALL_AUTHORIZATION_DELTA';end if;
 perform set_config('saas.provider_install_receipt',jsonb_build_object('check','TASK8_PROVIDER_TEST_STAGING_INSTALL_V1',
 'result','PASS','capturedAt',current_timestamp,'providerSettings',v_state->'settings','providerCounts',v_state->'counts',
 'originalProfilePreserved',true,'roleMembershipsRestored',true,'providerTableCount',8,'providerRoutineCount',17,
 'namespaceOwner','postgres','providerApiCalled',false,'productionActivation',false)::text,true);
end $provider_verify$;
select current_setting('saas.provider_install_receipt')::jsonb as task8_result;
commit;
-- Independent post-commit aggregate/catalog verification, with no role elevation.
begin read only;set local statement_timeout='15s';set local search_path=pg_catalog,public;
do $provider_verify$declare v_state jsonb;begin
 if current_user<>'postgres' or session_user<>'postgres' or current_database()<>'postgres'
   or current_setting('server_version_num')::integer/10000<>17
   or not exists(select from pg_roles where rolname='postgres' and rolcanlogin and not rolsuper and rolbypassrls and rolcreaterole)
   then raise exception 'TASK8_PROVIDER_INSTALL_AUTHORITY_MISMATCH';end if;
 if ((select (v - array['capturedAt','transactionReadOnly','providerNamespacePresent','providerObjects','providerRoutines'])
    ||jsonb_build_object('namespaces',(select jsonb_agg(x order by x->>'name')from jsonb_array_elements(v->'namespaces')x
      where x->>'name'<>'saas_billing_test')) from(select (select jsonb_build_object(
  'check', 'TASK8_PROVIDER_TEST_INFRASTRUCTURE_PREFLIGHT_V1',
  'capturedAt', current_timestamp,
  'transactionReadOnly', current_setting('transaction_read_only'),
  'serverMajor', current_setting('server_version_num')::integer / 10000,
  'operator', (select jsonb_build_object('role', current_user, 'sessionRole', session_user,
    'login', rolcanlogin, 'superuser', rolsuper, 'bypassRls', rolbypassrls, 'createRole', rolcreaterole,
    'databaseCreate', has_database_privilege(current_user, current_database(), 'CREATE')) from pg_roles where rolname = current_user),
  'runtimeConfig', (select jsonb_build_object('rows', count(*), 'enabled', bool_or(enabled),
    'productionActivation', bool_or(production_activation), 'providerMode', max(provider_mode)) from saas_control.runtime_config),
  'safetyCounts', jsonb_build_object(
    'adminGrants', (select count(*) from saas_control.admin_grants),
    'managedTenants', (select count(*) from saas_control.tenant_lifecycle),
    'planVersions', (select count(*) from saas_control.plan_versions),
    'contracts', (select count(*) from saas_control.contracts),
    'subscriptions', (select count(*) from saas_control.subscriptions),
    'invoices', (select count(*) from saas_control.invoices),
    'paymentEvidence', (select count(*) from saas_control.payment_evidence)),
  'roles', (select jsonb_agg(jsonb_build_object('name', rolname, 'login', rolcanlogin, 'inherit', rolinherit,
    'superuser', rolsuper, 'bypassRls', rolbypassrls, 'createRole', rolcreaterole, 'createDb', rolcreatedb,
    'replication', rolreplication) order by rolname) from pg_roles
    where rolname in ('saas_control_owner', 'app_tenant_runtime', 'supabase_admin', 'anon', 'authenticated', 'service_role')),
  'memberships', (select coalesce(jsonb_agg(jsonb_build_object('role', r.rolname, 'member', u.rolname,
    'grantor', g.rolname, 'admin', m.admin_option, 'inherit', m.inherit_option, 'set', m.set_option)
    order by r.rolname, u.rolname, g.rolname), '[]'::jsonb)
    from pg_auth_members m join pg_roles r on r.oid = m.roleid join pg_roles u on u.oid = m.member
    join pg_roles g on g.oid = m.grantor
    where r.rolname in ('saas_control_owner', 'app_tenant_runtime') or u.rolname in ('saas_control_owner', 'app_tenant_runtime')),
  'operatorRoleAccess', jsonb_build_object(
    'ownerSet', pg_has_role(current_user, 'saas_control_owner', 'SET'),
    'ownerUsage', pg_has_role(current_user, 'saas_control_owner', 'USAGE'),
    'runtimeSet', pg_has_role(current_user, 'app_tenant_runtime', 'SET'),
    'runtimeUsage', pg_has_role(current_user, 'app_tenant_runtime', 'USAGE')),
  'namespaces', (select jsonb_agg(jsonb_build_object('name', n.nspname, 'owner', r.rolname,
    'aclFingerprint', md5(n.nspacl::text)) order by n.nspname)
    from pg_namespace n join pg_roles r on r.oid = n.nspowner where n.nspname in ('public', 'saas_control', 'saas_billing_test')),
  'providerNamespacePresent', to_regnamespace('saas_billing_test') is not null,
  'providerObjects', (select coalesce(jsonb_agg(jsonb_build_object('name', c.relname, 'kind', c.relkind,
    'owner', r.rolname, 'rls', c.relrowsecurity, 'forceRls', c.relforcerowsecurity) order by c.relname), '[]'::jsonb)
    from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_roles r on r.oid = c.relowner
    where n.nspname = 'saas_billing_test'),
  'providerRoutines', (select coalesce(jsonb_agg(jsonb_build_object('name', p.proname,
    'arguments', pg_get_function_identity_arguments(p.oid), 'owner', r.rolname, 'definer', p.prosecdef,
    'fingerprintLf', md5(replace(pg_get_functiondef(p.oid), E'\r\n', E'\n'))) order by p.proname, p.oid), '[]'::jsonb)
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace join pg_roles r on r.oid = p.proowner
    where n.nspname = 'saas_billing_test' and p.prokind = 'f'),
  'canonicalRelations', (select jsonb_agg(jsonb_build_object('relation', c.oid::regclass::text,
    'owner', r.rolname, 'kind', c.relkind, 'rls', c.relrowsecurity, 'forceRls', c.relforcerowsecurity,
    'aclFingerprint', md5(c.relacl::text), 'rowSecurityActiveForOperator', row_security_active(c.oid)) order by c.oid::regclass::text)
    from pg_class c join pg_roles r on r.oid = c.relowner where c.oid in (
      'public.tenants'::regclass, 'public.hotels'::regclass, 'public.admin_users'::regclass, 'public.auth_sessions'::regclass,
      'saas_control.runtime_config'::regclass, 'saas_control.admin_grants'::regclass, 'saas_control.tenant_lifecycle'::regclass,
      'saas_control.plan_versions'::regclass, 'saas_control.contracts'::regclass, 'saas_control.subscriptions'::regclass,
      'saas_control.invoices'::regclass, 'saas_control.payment_evidence'::regclass, 'saas_control.audit_events'::regclass)),
  'controlRoutines', (select jsonb_agg(jsonb_build_object('name', p.proname,
    'arguments', pg_get_function_identity_arguments(p.oid), 'owner', r.rolname, 'definer', p.prosecdef,
    'fingerprintLf', md5(replace(pg_get_functiondef(p.oid), E'\r\n', E'\n')),
    'aclFingerprint', md5(p.proacl::text)) order by p.proname, p.oid)
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace join pg_roles r on r.oid = p.proowner
    where n.nspname = 'saas_control' and p.prokind = 'f'),
  'ownerDefaultAcls', (select coalesce(jsonb_agg(jsonb_build_object('role', r.rolname,
    'namespace', coalesce(n.nspname, 'GLOBAL'), 'objectType', d.defaclobjtype, 'fingerprint', md5(d.defaclacl::text),
    'grants', (select coalesce(jsonb_agg(jsonb_build_object('grantor', g.rolname,
      'grantee', coalesce(u.rolname, 'PUBLIC'), 'privilege', x.privilege_type, 'grantable', x.is_grantable)
      order by x.grantee, x.grantor, x.privilege_type), '[]'::jsonb)
      from aclexplode(d.defaclacl) x join pg_roles g on g.oid = x.grantor left join pg_roles u on u.oid = x.grantee))
    order by d.defaclnamespace, d.defaclobjtype), '[]'::jsonb)
    from pg_default_acl d join pg_roles r on r.oid = d.defaclrole left join pg_namespace n on n.oid = d.defaclnamespace
    where r.rolname = 'saas_control_owner'),
  'scope', 'CATALOG_METADATA_AND_SEVEN_SAFETY_COUNTS_ONLY'
))::jsonb v)q)) is distinct from ((select (v - array['capturedAt','transactionReadOnly','providerNamespacePresent','providerObjects','providerRoutines'])
    ||jsonb_build_object('namespaces',(select jsonb_agg(x order by x->>'name')from jsonb_array_elements(v->'namespaces')x
      where x->>'name'<>'saas_billing_test')) from(select ('{"check":"TASK8_PROVIDER_TEST_INFRASTRUCTURE_PREFLIGHT_V1","roles":[{"name":"anon","login":false,"inherit":true,"createDb":false,"bypassRls":false,"superuser":false,"createRole":false,"replication":false},{"name":"app_tenant_runtime","login":true,"inherit":false,"createDb":false,"bypassRls":false,"superuser":false,"createRole":false,"replication":false},{"name":"authenticated","login":false,"inherit":true,"createDb":false,"bypassRls":false,"superuser":false,"createRole":false,"replication":false},{"name":"saas_control_owner","login":false,"inherit":false,"createDb":false,"bypassRls":false,"superuser":false,"createRole":false,"replication":false},{"name":"service_role","login":false,"inherit":true,"createDb":false,"bypassRls":true,"superuser":false,"createRole":false,"replication":false},{"name":"supabase_admin","login":true,"inherit":true,"createDb":true,"bypassRls":true,"superuser":true,"createRole":true,"replication":true}],"scope":"CATALOG_METADATA_AND_SEVEN_SAFETY_COUNTS_ONLY","operator":{"role":"postgres","login":true,"bypassRls":true,"superuser":false,"createRole":true,"sessionRole":"postgres","databaseCreate":true},"capturedAt":"2026-11-14T05:25:58.864939+00:00","namespaces":[{"name":"public","owner":"pg_database_owner","aclFingerprint":"f425c6c194f044e98025cceda15aaa66"},{"name":"saas_control","owner":"saas_control_owner","aclFingerprint":"6733db4eafa60f1c585bb2d3abaebc98"}],"memberships":[{"set":false,"role":"app_tenant_runtime","admin":true,"member":"postgres","grantor":"supabase_admin","inherit":false},{"set":false,"role":"saas_control_owner","admin":true,"member":"postgres","grantor":"supabase_admin","inherit":false}],"serverMajor":17,"safetyCounts":{"invoices":0,"contracts":0,"adminGrants":0,"planVersions":0,"subscriptions":0,"managedTenants":0,"paymentEvidence":0},"runtimeConfig":{"rows":1,"enabled":false,"providerMode":"mock_test","productionActivation":false},"controlRoutines":[{"name":"assert_unused_draft","owner":"saas_control_owner","definer":false,"arguments":"tid uuid, pid bigint","fingerprintLf":"9ae932fe0e7fe375aca54cf998d28f36","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"authorize","owner":"saas_control_owner","definer":false,"arguments":"session_uuid uuid, session_version bigint, operation text, tenant_uuid uuid","fingerprintLf":"6c78323fa05cc30f76b7d54f01aaa381","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"can_use","owner":"saas_control_owner","definer":true,"arguments":"session_uuid uuid, session_version bigint, tenant_uuid uuid, property_bigint bigint, capability text, operation text","fingerprintLf":"82edd7411e7e11f6fc9a4a005549b3ff","aclFingerprint":"8e4762dddde844d4e3a92579273aaff9"},{"name":"commercial_window_allowed","owner":"saas_control_owner","definer":false,"arguments":"recorded_status text, period_end timestamp with time zone, grace_end timestamp with time zone, decision_at timestamp with time zone","fingerprintLf":"0c371be5f136c58cac2fa588ce4ef41b","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"consume_stepup","owner":"saas_control_owner","definer":false,"arguments":"session_uuid uuid, session_version bigint, operation text, payload jsonb, token text","fingerprintLf":"391e6fd2895daeb4069726b67106b029","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"digest","owner":"saas_control_owner","definer":false,"arguments":"value jsonb","fingerprintLf":"3e013c8825af4f8fa8f3a04c7488daa4","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"execute","owner":"saas_control_owner","definer":true,"arguments":"session_uuid uuid, session_version bigint, operation text, payload jsonb, idempotency_key text, stepup_token text","fingerprintLf":"a49edfff5c2e96bd5d4c05e080380c12","aclFingerprint":"8e4762dddde844d4e3a92579273aaff9"},{"name":"fail","owner":"saas_control_owner","definer":false,"arguments":"code text","fingerprintLf":"43bdf85c85f6007521a3037b9aacb12c","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"immutable_plan","owner":"saas_control_owner","definer":false,"arguments":"","fingerprintLf":"29cff1daf602deda084839d83e7f31a6","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"immutable_record","owner":"saas_control_owner","definer":false,"arguments":"","fingerprintLf":"c13edcc788e90a5ba9e88c92bf7dc272","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"issue_stepup","owner":"saas_control_owner","definer":true,"arguments":"session_uuid uuid, session_version bigint, operation text, payload jsonb","fingerprintLf":"84fd914dddaf0d5cdd59230ba83964f3","aclFingerprint":"8e4762dddde844d4e3a92579273aaff9"},{"name":"plan_projection","owner":"saas_control_owner","definer":false,"arguments":"p saas_control.plan_versions","fingerprintLf":"5c9a6242f36aefc8bb449cd9b12be0a8","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"readiness","owner":"saas_control_owner","definer":false,"arguments":"tid uuid","fingerprintLf":"a6e678bdf8cce5f8099bef81344cb3f9","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"realize_step","owner":"saas_control_owner","definer":false,"arguments":"tid uuid, pid bigint, step text, value jsonb","fingerprintLf":"d72b558e158d89cdd13cc1cbece4cf75","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"register_owner","owner":"saas_control_owner","definer":true,"arguments":"session_uuid uuid, session_version bigint, tenant_uuid uuid, property_bigint bigint, display_name text, credential_digest text, bcrypt_hash text, idempotency_key text, stepup_token text","fingerprintLf":"5be409da1f0e998dfe6e5f84d97ccd77","aclFingerprint":"8e4762dddde844d4e3a92579273aaff9"},{"name":"resource_quota_guard","owner":"saas_control_owner","definer":true,"arguments":"","fingerprintLf":"d37d61becb1e9aa57d9fb3a566519dca","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"sensitive","owner":"saas_control_owner","definer":false,"arguments":"operation text","fingerprintLf":"13d611fb556a8e2cbaccd00b71babcdd","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"shape","owner":"saas_control_owner","definer":false,"arguments":"value jsonb, required text[], optional text[]","fingerprintLf":"63b59488c16839bad95e76d240fb8872","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"subscription_projection","owner":"saas_control_owner","definer":false,"arguments":"tid uuid","fingerprintLf":"72945ddcfa2258ffce0501615f433e7c","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"tenant_projection","owner":"saas_control_owner","definer":false,"arguments":"l saas_control.tenant_lifecycle","fingerprintLf":"e04d388755455c1dc806866e73a78e64","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"usage","owner":"saas_control_owner","definer":false,"arguments":"tid uuid","fingerprintLf":"2854d5edcf62ece257f98b6edf44db6f","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"},{"name":"validate_step","owner":"saas_control_owner","definer":false,"arguments":"kind text, step text, value jsonb","fingerprintLf":"581595eb711b276c8297226d79cd6536","aclFingerprint":"ed7271b877f42120584a52bf235f18fb"}],"providerObjects":[],"ownerDefaultAcls":[{"role":"saas_control_owner","grants":[{"grantee":"saas_control_owner","grantor":"saas_control_owner","grantable":false,"privilege":"EXECUTE"}],"namespace":"GLOBAL","objectType":"f","fingerprint":"ed7271b877f42120584a52bf235f18fb"}],"providerRoutines":[],"canonicalRelations":[{"rls":true,"kind":"r","owner":"postgres","forceRls":false,"relation":"admin_users","aclFingerprint":"e4425b6978962d6aa486d041d6e0fa5c","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"postgres","forceRls":true,"relation":"auth_sessions","aclFingerprint":"e8b2c254df480272a22dcb15e5499e83","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"postgres","forceRls":true,"relation":"hotels","aclFingerprint":"71f8aec5b382721ff84cabf223d6ef48","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"saas_control_owner","forceRls":true,"relation":"saas_control.admin_grants","aclFingerprint":"6777dad8291f93ea9d0f38b0490db062","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"saas_control_owner","forceRls":true,"relation":"saas_control.audit_events","aclFingerprint":"6777dad8291f93ea9d0f38b0490db062","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"saas_control_owner","forceRls":true,"relation":"saas_control.contracts","aclFingerprint":"6777dad8291f93ea9d0f38b0490db062","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"saas_control_owner","forceRls":true,"relation":"saas_control.invoices","aclFingerprint":"6777dad8291f93ea9d0f38b0490db062","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"saas_control_owner","forceRls":true,"relation":"saas_control.payment_evidence","aclFingerprint":"6777dad8291f93ea9d0f38b0490db062","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"saas_control_owner","forceRls":true,"relation":"saas_control.plan_versions","aclFingerprint":"6777dad8291f93ea9d0f38b0490db062","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"saas_control_owner","forceRls":true,"relation":"saas_control.runtime_config","aclFingerprint":"6777dad8291f93ea9d0f38b0490db062","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"saas_control_owner","forceRls":true,"relation":"saas_control.subscriptions","aclFingerprint":"6777dad8291f93ea9d0f38b0490db062","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"saas_control_owner","forceRls":true,"relation":"saas_control.tenant_lifecycle","aclFingerprint":"6777dad8291f93ea9d0f38b0490db062","rowSecurityActiveForOperator":false},{"rls":true,"kind":"r","owner":"postgres","forceRls":false,"relation":"tenants","aclFingerprint":"e4425b6978962d6aa486d041d6e0fa5c","rowSecurityActiveForOperator":false}],"operatorRoleAccess":{"ownerSet":false,"ownerUsage":false,"runtimeSet":false,"runtimeUsage":false},"transactionReadOnly":"on","providerNamespacePresent":false}'::jsonb)::jsonb v)q))then raise exception 'TASK8_PROVIDER_INSTALL_BASELINE_DRIFT';end if;
 v_state:=saas_billing_test.installation_state();
 if v_state->'settings' is distinct from '{"rows":1,"enabled":false,"mode":"test","productionActivation":false}'::jsonb
 or exists(select from jsonb_each(v_state->'counts')x where x.value<>'0'::jsonb)
 or v_state->>'coreFingerprint'<>'0c0420fa78edcd5f9efde01d59a5b847'
 then raise exception 'TASK8_PROVIDER_INSTALL_NEW_PROFILE_MISMATCH';end if;
 if (select count(*)from pg_proc where pronamespace='saas_billing_test'::regnamespace)<>17
 or not exists(select from pg_proc p where p.oid='saas_billing_test.installation_state()'::regprocedure
  and p.proowner='saas_control_owner'::regrole and p.prosecdef and p.provolatile='s'
  and p.proconfig=array['search_path=pg_catalog']and md5(replace(p.prosrc,E'\r\n',E'\n'))='cc871325cd0d64fc736dbfeaff9c3d22')
 or exists(select from pg_proc p cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner)))a
   where p.oid='saas_billing_test.installation_state()'::regprocedure
   and(a.grantee not in('saas_control_owner'::regrole,'postgres'::regrole)or a.privilege_type<>'EXECUTE'or a.is_grantable))
 or not has_function_privilege('postgres','saas_billing_test.installation_state()','EXECUTE')
 or (select nspowner from pg_namespace where nspname='saas_billing_test')<>'postgres'::regrole
 or not has_schema_privilege('saas_control_owner','saas_billing_test','USAGE')
 or has_schema_privilege('saas_control_owner','saas_billing_test','CREATE')
 or not has_schema_privilege('app_tenant_runtime','saas_billing_test','USAGE')
 or has_schema_privilege('app_tenant_runtime','saas_billing_test','CREATE')
 or exists(select from pg_namespace n cross join lateral aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner)))a
  where n.nspname='saas_billing_test'and(a.grantee not in('postgres'::regrole,'saas_control_owner'::regrole,'app_tenant_runtime'::regrole)
  or a.grantee<>'postgres'::regrole and a.privilege_type<>'USAGE'or a.is_grantable))
 then raise exception 'TASK8_PROVIDER_INSTALL_AUTHORIZATION_DELTA';end if;
 perform set_config('saas.provider_install_receipt',jsonb_build_object('check','TASK8_PROVIDER_TEST_STAGING_INSTALL_V1',
 'result','PASS','capturedAt',current_timestamp,'providerSettings',v_state->'settings','providerCounts',v_state->'counts',
 'originalProfilePreserved',true,'roleMembershipsRestored',true,'providerTableCount',8,'providerRoutineCount',17,
 'namespaceOwner','postgres','providerApiCalled',false,'productionActivation',false)::text,true);
end $provider_verify$;
select current_setting('saas.provider_install_receipt')::jsonb as task8_result;
commit;
