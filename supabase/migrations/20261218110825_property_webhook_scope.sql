-- Razorpay property callbacks enter over PostgREST, outside a tenant request.
-- Scope both transactions independently. Keep the existing RLS checks, the
-- account/secret guard and canonical ownership-on-intent-link triggers intact.
-- Recovery: retain queued events. Revert the caller before removing the new
-- RPC, and restore complete_payment_webhook from create-payment-correctness-hardening.sql
-- only after draining the inbox. The pre-fix code cannot accept property events.
set local lock_timeout = '4s';
set local statement_timeout = '25s';

do $preflight$
begin
  if not exists (
    select 1 from pg_proc where oid = 'public.complete_payment_webhook(uuid,text,boolean,uuid,text,boolean)'::regprocedure
      and prosecdef and md5(replace(prosrc,chr(13),'')) = '3263a790170ca5293e8c303109d257c4'
  ) or not exists (
    select 1 from pg_trigger
    where tgrelid = 'public.payment_webhook_inbox'::regclass and tgenabled in ('O','A')
      and tgfoid = 'public.task5_guard_webhook_gateway_binding()'::regprocedure
  ) then
    raise exception 'Unexpected webhook worker or binding guard. Review before upgrading.';
  end if;
end
$preflight$;

-- Only the authenticated server supplies the scope. The original trigger
-- independently verifies the account, merchant and secret inside that scope.
create function public.enqueue_property_payment_webhook(
  p_tenant_id uuid, p_property_id bigint, p_event jsonb
) returns jsonb
language plpgsql security invoker
set search_path = pg_catalog, public
as $enqueue$
declare
  prior_tenant text := current_setting('app.tenant_id', true);
  prior_property text := current_setting('app.property_id', true);
  receipt jsonb;
begin
  if p_tenant_id is null or p_property_id is null or p_property_id <= 0
     or p_event->>'provider' is distinct from 'razorpay'
     or nullif(p_event->>'gateway_account_id', '') is null
     or nullif(p_event->>'webhook_secret_ref', '') is null then
    raise exception using errcode = '23514', message = 'PROPERTY_WEBHOOK_SCOPE_REQUIRED';
  end if;
  perform set_config('app.tenant_id', p_tenant_id::text, true);
  perform set_config('app.property_id', p_property_id::text, true);
  insert into public.payment_webhook_inbox as w
    (provider, merchant_ref, gateway_account_id, webhook_secret_ref,
     provider_event_id, payload_digest, event_type, payload, status)
  values
    ('razorpay', p_event->>'merchant_ref', (p_event->>'gateway_account_id')::uuid,
     p_event->>'webhook_secret_ref', p_event->>'provider_event_id',
     p_event->>'payload_digest', p_event->>'event_type', p_event->'payload', 'RECEIVED')
  returning jsonb_build_object('id', w.id, 'status', w.status) into receipt;
  perform set_config('app.tenant_id', coalesce(prior_tenant,''), true);
  perform set_config('app.property_id', coalesce(prior_property,''), true);
  return receipt;
end;
$enqueue$;

revoke all on function public.enqueue_property_payment_webhook(uuid,bigint,jsonb)
  from public, anon, authenticated, app_tenant_runtime, app_tenant_rpc_owner, app_payment_gateway_secret_owner;
grant execute on function public.enqueue_property_payment_webhook(uuid,bigint,jsonb) to service_role;

-- The worker runs in a different transaction. Derive scope from the leased
-- row's original account, never from the event payload or proposed intent.
create or replace function public.complete_payment_webhook(
  p_id uuid, p_lease_owner text, p_success boolean, p_payment_intent_id uuid default null,
  p_last_error text default null, p_dead_letter boolean default false
) returns boolean
language plpgsql security definer
set search_path = pg_catalog, public
as $complete$
declare
  prior_tenant text := current_setting('app.tenant_id', true);
  prior_property text := current_setting('app.property_id', true);
  v_tenant uuid;
  v_property bigint;
  v_account uuid;
  v_count integer;
begin
  select w.gateway_account_id, a.tenant_id, a.property_id into v_account, v_tenant, v_property
  from public.payment_webhook_inbox w
  left join public.payment_gateway_accounts a on a.id=w.gateway_account_id
    and a.provider=w.provider and a.merchant_ref=w.merchant_ref
  where w.id=p_id and w.status='PROCESSING' and w.lease_owner=p_lease_owner
  for update of w;
  if not found then return false; end if;
  if v_account is not null then
    if v_tenant is null or v_property is null then
      raise exception using errcode='23514', message='PROPERTY_WEBHOOK_ACCOUNT_MISMATCH';
    end if;
    perform set_config('app.tenant_id', v_tenant::text, true);
    perform set_config('app.property_id', v_property::text, true);
  end if;
  update public.payment_webhook_inbox
     set status = case when p_success then 'PROCESSED' when p_dead_letter then 'DEAD_LETTER' else 'FAILED' end,
         payment_intent_id = coalesce(p_payment_intent_id, payment_intent_id),
         last_error = case when p_success then null else left(coalesce(p_last_error, 'processing failed'), 500) end,
         processed_at = case when p_success then now() else null end,
         lease_owner = null, lease_until = null, updated_at = now()
   where id = p_id and status = 'PROCESSING' and lease_owner = p_lease_owner;
  get diagnostics v_count = row_count;
  perform set_config('app.tenant_id', coalesce(prior_tenant,''), true);
  perform set_config('app.property_id', coalesce(prior_property,''), true);
  return v_count = 1;
end;
$complete$;
revoke all on function public.complete_payment_webhook(uuid,text,boolean,uuid,text,boolean)
  from public, anon, authenticated, app_tenant_runtime, app_tenant_rpc_owner, app_payment_gateway_secret_owner;
grant execute on function public.complete_payment_webhook(uuid,text,boolean,uuid,text,boolean) to service_role;
notify pgrst, 'reload schema';
