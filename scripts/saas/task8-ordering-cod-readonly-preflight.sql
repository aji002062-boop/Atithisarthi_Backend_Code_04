-- TASK 8 / ORDERING-COD-ACL-14. Confirm the isolated staging project before running.
-- Catalog, runtime safety values and aggregate counts only.
begin isolation level repeatable read read only;
set local lock_timeout = '2s';
set local statement_timeout = '15s';
set local search_path = pg_catalog, public;

with roles as (
  select to_regrole('saas_control_owner') as control_owner,
    to_regrole('app_tenant_runtime') as app_runtime
), ordering_table as (
  select c.oid, c.relowner, c.relrowsecurity, c.relforcerowsecurity
  from pg_class c where c.oid = 'public.hotel_ordering_settings'::regclass
), policy_profile as (
  select jsonb_object_agg(p.polname, jsonb_build_object(
    'command', p.polcmd, 'permissive', p.polpermissive,
    'ownerOnly', p.polroles = array[r.control_owner::oid],
    'usingFingerprint', md5(pg_get_expr(p.polqual, p.polrelid)),
    'checkFingerprint', md5(pg_get_expr(p.polwithcheck, p.polrelid))
  )) as value
  from pg_policy p cross join roles r
  where p.polrelid = 'public.hotel_ordering_settings'::regclass
    and p.polname in ('task8_setup_read', 'task8_draft_config_update')
)
select jsonb_build_object(
  'check', 'TASK8_ORDERING_COD_ACL_PREFLIGHT_V1',
  'transactionReadOnly', current_setting('transaction_read_only'),
  'capturedAt', current_timestamp,
  'operator', current_user,
  'orderingOwner', pg_get_userbyid(t.relowner),
  'orderingRls', t.relrowsecurity,
  'orderingForceRls', t.relforcerowsecurity,
  'ownerRoleRestricted', exists (select from pg_roles p where p.oid = r.control_owner
    and not p.rolcanlogin and not p.rolsuper and not p.rolbypassrls and not p.rolinherit),
  'ownerHasTableSelect', has_table_privilege(r.control_owner, t.oid, 'SELECT'),
  'ownerHasCodSelect', has_column_privilege(r.control_owner, t.oid, 'cash_on_delivery_enabled', 'SELECT'),
  'ownerHasCodUpdate', has_column_privilege(r.control_owner, t.oid, 'cash_on_delivery_enabled', 'UPDATE'),
  'runtimeHasCodSelect', has_column_privilege(r.app_runtime, t.oid, 'cash_on_delivery_enabled', 'SELECT'),
  'ownerHasAuditInsert', has_any_column_privilege(r.control_owner, 'public.hotel_ordering_settings_audit'::regclass, 'INSERT'),
  'realizeStepFingerprintLf', md5(replace(pg_get_functiondef(to_regprocedure('saas_control.realize_step(uuid,bigint,text,jsonb)')), E'\r\n', E'\n')),
  'task8Policies', p.value,
  'runtimeConfig', (select jsonb_build_object('rows', count(*), 'enabled', bool_or(enabled),
    'productionActivation', bool_or(production_activation), 'providerMode', max(provider_mode)) from saas_control.runtime_config),
  'adminGrants', (select count(*) from saas_control.admin_grants),
  'managedTenants', (select count(*) from saas_control.tenant_lifecycle)
) as task8_result
from roles r cross join ordering_table t cross join policy_profile p;

commit;
