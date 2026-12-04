-- Operator-run diagnostic for SQL Editor transaction-mode behavior.
-- Manually confirm the Supabase Dashboard project, branch, and production badge first.
-- This reads session metadata only; it does not inspect application data or alter objects.
-- Stop on any error. Run the entire file as one execution; do not run a selection.
begin isolation level repeatable read read only;

select jsonb_build_object(
  'check','TASK8_PHASE2_READONLY_MODE_DIAGNOSTIC_V1',
  'capturedAt',clock_timestamp(),
  'database',current_database(),
  'operator',current_user,
  'sessionRole',session_user,
  'serverMajor',current_setting('server_version_num')::integer/10000,
  'transactionReadOnly',current_setting('transaction_read_only'),
  'transactionIsolation',current_setting('transaction_isolation'),
  'projectIdentityVerifiedBySql',false
) as task8_result;

rollback;
