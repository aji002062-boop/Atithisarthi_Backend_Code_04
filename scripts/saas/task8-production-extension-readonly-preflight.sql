-- MANUAL TARGET BINDING REQUIRED: Supabase project bshkrtyrykaxaypzntzv.
-- Use its SQL Editor as postgres in database postgres. This file cannot prove project identity.
-- Read-only baseline verification plus catalog capture; no extension acceptance or installation.
-- PRE-EXTENSION ONLY. Approved foreign keys may add internal RI triggers to existing tables.
-- Extension-aware post-install verification must review exact approved metadata deltas and new schemas.
-- This baseline verifier is not an extension post-install verifier.
-- Original verifier source SHA256: e6ccb6788ade1f3882f31dca0c7a09ba2b767711a63e62298a43fe8dcbcbeaa7
-- Independent post-commit aggregate/catalog verification, with no role elevation.
begin isolation level repeatable read read only;set local statement_timeout='15s';set local search_path=pg_catalog,public;
-- Inspect the diagnostic before invoking any of its code. Catalog only.
do $extension_diagnostic_guard$
begin
 if(select count(*)from pg_proc p join pg_namespace n on n.oid=p.pronamespace join pg_language l on l.oid=p.prolang
  where n.nspname='saas_billing_test'and p.proname='installation_state'and p.pronargs=0 and p.pronargdefaults=0
   and p.prokind='f'and p.prorettype='pg_catalog.jsonb'::regtype and not p.proretset and p.provariadic=0
   and pg_get_userbyid(p.proowner)='saas_control_owner'and p.prosecdef and p.provolatile='s'
   and l.lanname='plpgsql'and p.probin is null and p.prosupport=0
   and p.proconfig=array['search_path=pg_catalog']
   and md5(replace(p.prosrc,E'\r\n',E'\n'))='cc871325cd0d64fc736dbfeaff9c3d22'
   and not exists(select from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner)))a
    where a.grantee not in((select oid from pg_roles where rolname='saas_control_owner'),(select oid from pg_roles where rolname='postgres'))
     or a.privilege_type<>'EXECUTE'or a.is_grantable)
   and has_function_privilege('postgres',p.oid,'EXECUTE'))<>1
 then raise exception 'TASK8_EXTENSION_BASELINE_DIAGNOSTIC_MISMATCH';end if;
end $extension_diagnostic_guard$;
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
select jsonb_build_object(
 'check','TASK8_PRODUCTION_EXTENSION_PREFLIGHT_V1','result','CAPTURED','capturedAt',current_timestamp,
 'transactionReadOnly',current_setting('transaction_read_only'),
 'transactionIsolation',current_setting('transaction_isolation'),
 'manualProjectBinding','bshkrtyrykaxaypzntzv','projectIdentityVerifiedBySql',false,
 'baselineVerification',current_setting('saas.provider_install_receipt')::jsonb,
 'projectionNamespacePresent',to_regnamespace('saas_billing_projection_test')is not null,
 'domainNamespacePresent',to_regnamespace('saas_domains_test')is not null,
 'extensionMetadata',jsonb_build_object(
 'scope','CATALOG_METADATA_ONLY_NO_EXTENSION_ACCEPTANCE',
 'projectionNamespacePresent',to_regnamespace('saas_billing_projection_test')is not null,
 'domainNamespacePresent',to_regnamespace('saas_domains_test')is not null,
 'canonicalRelations',(select jsonb_agg(jsonb_build_object(
  'relation',wanted.name,'present',c.oid is not null,
  'metadata',case when c.oid is null then null else jsonb_build_object(
   'owner',pg_get_userbyid(c.relowner),'kind',c.relkind,'rls',c.relrowsecurity,'forceRls',c.relforcerowsecurity,
   'aclFingerprint',md5(c.relacl::text),'rowSecurityActiveForOperator',row_security_active(c.oid),
   'columns',(select coalesce(jsonb_agg(jsonb_build_object('name',a.attname,'type',format_type(a.atttypid,a.atttypmod),
    'notNull',a.attnotnull,'identity',a.attidentity,'generated',a.attgenerated,'aclFingerprint',md5(a.attacl::text),
    'defaultFingerprintLf',md5(replace(pg_get_expr(d.adbin,d.adrelid),E'\r\n',E'\n')))
    order by a.attnum),'[]'::jsonb)from pg_attribute a left join pg_attrdef d on d.adrelid=a.attrelid and d.adnum=a.attnum
    where a.attrelid=c.oid and a.attnum>0 and not a.attisdropped),
   'constraints',(select coalesce(jsonb_agg(jsonb_build_object('name',x.conname,'type',x.contype,'validated',x.convalidated,
    'deferrable',x.condeferrable,'initiallyDeferred',x.condeferred,
    'columns',(select coalesce(jsonb_agg(a.attname order by k.ordinality),'[]'::jsonb)from unnest(x.conkey)with ordinality k(attnum,ordinality)
     join pg_attribute a on a.attrelid=x.conrelid and a.attnum=k.attnum),
    'referencedRelation',(select n.nspname||'.'||r.relname from pg_class r join pg_namespace n on n.oid=r.relnamespace where r.oid=x.confrelid),
    'referencedColumns',(select coalesce(jsonb_agg(a.attname order by k.ordinality),'[]'::jsonb)from unnest(x.confkey)with ordinality k(attnum,ordinality)
     join pg_attribute a on a.attrelid=x.confrelid and a.attnum=k.attnum),
    'fingerprintLf',md5(replace(pg_get_constraintdef(x.oid,false),E'\r\n',E'\n')))
    order by x.conname),'[]'::jsonb)from pg_constraint x where x.conrelid=c.oid),
   'indexes',(select coalesce(jsonb_agg(jsonb_build_object('name',r.relname,'unique',i.indisunique,'primary',i.indisprimary,
    'valid',i.indisvalid,'ready',i.indisready,'fingerprintLf',md5(replace(pg_get_indexdef(i.indexrelid),E'\r\n',E'\n')))
    order by r.relname),'[]'::jsonb)from pg_index i join pg_class r on r.oid=i.indexrelid where i.indrelid=c.oid),
   'triggers',(select coalesce(jsonb_agg(jsonb_build_object('name',t.tgname,'enabled',t.tgenabled,'internal',t.tgisinternal,
    'fingerprintLf',md5(replace(pg_get_triggerdef(t.oid,false),E'\r\n',E'\n')),
    'routine',n.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||')',
    'routineFingerprintLf',md5(replace(pg_get_functiondef(p.oid),E'\r\n',E'\n')))
    order by t.tgname),'[]'::jsonb)from pg_trigger t join pg_proc p on p.oid=t.tgfoid join pg_namespace n on n.oid=p.pronamespace where t.tgrelid=c.oid),
   'policies',(select coalesce(jsonb_agg(jsonb_build_object('name',p.polname,'command',p.polcmd,'permissive',p.polpermissive,
    'roleNames',(select coalesce(jsonb_agg(case when r=0 then'PUBLIC'else pg_get_userbyid(r)end order by r),'[]'::jsonb)from unnest(p.polroles)r),
    'usingFingerprintLf',md5(replace(pg_get_expr(p.polqual,p.polrelid),E'\r\n',E'\n')),
    'checkFingerprintLf',md5(replace(pg_get_expr(p.polwithcheck,p.polrelid),E'\r\n',E'\n')))
    order by p.polname),'[]'::jsonb)from pg_policy p where p.polrelid=c.oid))end)
  order by wanted.name)from(values
  ('public.tenants'),
  ('public.hotels'),
  ('public.admin_users'),
  ('public.auth_sessions'),
  ('saas_control.runtime_config'),
  ('saas_control.admin_grants'),
  ('saas_control.tenant_lifecycle'),
  ('saas_control.plan_versions'),
  ('saas_control.contracts'),
  ('saas_control.subscriptions'),
  ('saas_control.invoices'),
  ('saas_control.payment_evidence'),
  ('saas_control.audit_events'),
  ('saas_control.domains'),
  ('saas_billing_test.intents'),
  ('saas_billing_test.inbox'),
  ('saas_billing_test.evidence')
 )wanted(name)left join pg_class c on c.oid=to_regclass(wanted.name)),
 'routines',(select coalesce(jsonb_agg(jsonb_build_object('schema',n.nspname,'name',p.proname,
  'arguments',pg_get_function_identity_arguments(p.oid),'owner',pg_get_userbyid(p.proowner),'definer',p.prosecdef,
  'volatility',p.provolatile,'parallel',p.proparallel,'configFingerprint',md5(p.proconfig::text),'aclFingerprint',md5(p.proacl::text),
  'fingerprintLf',md5(replace(pg_get_functiondef(p.oid),E'\r\n',E'\n')))
  order by n.nspname,p.proname,pg_get_function_identity_arguments(p.oid)),'[]'::jsonb)
  from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in('saas_control','saas_billing_test')and p.prokind='f')
),
 'extensionCompatibilityAccepted',false,'targetInstallationPerformed',false,'providerApiCalled',false,
 'productionActivation',false)as task8_result;
commit;
