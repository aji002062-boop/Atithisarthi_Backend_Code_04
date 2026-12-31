-- An explicit provider refusal has no Razorpay refund ID. Keep its owner,
-- receipt and amount for audit. Unknown outcomes retain the in-flight lock.
-- On rollback keep this compatible constraint and column. Never drop history.
set local lock_timeout='3s';
set local statement_timeout='20s';
alter table public.food_payment_refunds
  add column refusal_code text,
  drop constraint food_payment_refunds_check,
  add constraint food_refund_outcome_evidence check (
    (refusal_code is null and (status='unknown')=(provider_refund_id is null))
    or (status='failed' and provider_refund_id is null and reviewed_at is not null
      and refusal_code is not null and refusal_code in
        ('balance','window','method','limit','account','minimum','test_restriction'))
  );
grant update(refusal_code) on public.food_payment_refunds to app_tenant_runtime;
