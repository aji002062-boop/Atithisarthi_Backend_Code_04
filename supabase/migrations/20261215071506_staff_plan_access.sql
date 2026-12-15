-- Apply after the C15 control plane, as the existing function owner or an authorized migrator.
-- Keep the original RPC signatures, ownership, role restrictions and immutable ledger.
-- Refuse an unexpected installation instead of creating a privileged entry point with default ACLs.
do $check$
begin
  if (select count(*) from pg_proc where oid in (
    'saas_control.can_use(uuid,bigint,uuid,bigint,text,text)'::regprocedure,
    'saas_control.subscription_projection(uuid)'::regprocedure,
    'saas_control.readiness(uuid)'::regprocedure)
    and proowner='saas_control_owner'::regrole)<>3 then raise exception 'Unexpected control plane owner'; end if;
end $check$;

-- Cancelled access is paid through only when the preceding state allowed work.
-- Do not turn an unpaid or suspended subscription into a free active period.
set local role saas_control_owner;
create function saas_control.limit_cancelled_access() returns trigger language plpgsql
set search_path=pg_catalog as $guard$
begin
  if new.status='cancelled' and old.status in ('pending_payment','suspended') then
    new.period_ends_at:=least(old.period_ends_at,clock_timestamp());
    new.grace_ends_at:=new.period_ends_at;
  end if;
  return new;
end $guard$;
revoke all on function saas_control.limit_cancelled_access() from public,anon,authenticated,service_role,app_tenant_runtime;
create trigger limit_cancelled_access before update of status on saas_control.subscriptions
  for each row execute function saas_control.limit_cancelled_access();

create or replace function saas_control.can_use(session_uuid uuid, session_version bigint, tenant_uuid uuid, property_bigint bigint,
  capability text, operation text) returns jsonb language plpgsql security definer set search_path=pg_catalog,saas_control as $$
declare staff bigint; l saas_control.tenant_lifecycle; s saas_control.subscriptions; c saas_control.contracts; permitted boolean; why text;
  caps jsonb; active boolean; entitled boolean;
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
  if not found then return jsonb_build_object('allowed',true,'managed',false,'reason','unmanaged'); end if;
  if operation='security' then return jsonb_build_object('allowed',true,'managed',true); end if;
  if l.state<>'approved_for_test' or not exists(select 1 from saas_control.runtime_config where enabled) then
    return jsonb_build_object('allowed',false,'managed',true,'reason','tenant_restricted');
  end if;
  select * into s from saas_control.subscriptions where tenant_id=tenant_uuid;
  if not found then return jsonb_build_object('allowed',false,'managed',true,'reason','subscription_missing'); end if;
  select * into strict c from saas_control.contracts where id=s.contract_id and tenant_id=tenant_uuid;
  -- Only licensed modules belonging to this business are visible, including on GET.
  caps:=c.snapshot->'capabilities';
  if l.business_type='hotel' then caps:=caps||'{"pos":false,"qr_ordering":false}'::jsonb;
  elsif l.business_type='restaurant' then caps:=caps||'{"pms":false}'::jsonb; end if;
  active:=saas_control.commercial_window_allowed(s.status,s.period_ends_at,s.grace_ends_at,decision_time);
  entitled:=capability='continuity' or coalesce((caps->>capability)::boolean,false);
  -- Preserve scoped completion, refunds and historical reads after period end.
  permitted:=operation in('complete','refund','reconcile','export') or (entitled and (active or operation='read'));
  why:=case when not entitled then 'capability_not_entitled'
    when s.status='cancelled' and decision_time<s.period_ends_at then 'cancelled_paid_through'
    when s.status in('cancelled','suspended','pending_payment') then 'subscription_restricted'
    when decision_time>=s.grace_ends_at then 'subscription_expired'
    when decision_time>=s.period_ends_at then 'grace' else 'entitled' end;
  return jsonb_build_object('allowed',permitted,'managed',true,'reason',why,'limits',c.snapshot->'limits',
    'capabilities',caps,'commercialActive',active,'contractId',c.id,'productionBillingEnabled',false);
end $$;

create or replace function saas_control.readiness(tid uuid) returns jsonb language plpgsql stable
set search_path=pg_catalog,saas_control as $$
declare l saas_control.tenant_lifecycle; required text[]; missing text[]; counts jsonb; owner_ok boolean; configured boolean; eligible boolean;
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
  select exists(select 1 from saas_control.subscriptions s where s.tenant_id=tid and
    saas_control.commercial_window_allowed(s.status,s.period_ends_at,s.grace_ends_at,clock_timestamp())) into eligible;
  configured:=configured and (l.business_type='restaurant' or coalesce((counts->>'rooms')::bigint,0)>0)
    and (l.business_type='hotel' or coalesce((counts->>'menuItems')::bigint,0)>0);
  return jsonb_build_object('tenantId',tid,'missingSteps',to_jsonb(missing),'ownerAssigned',owner_ok,'usage',counts,
    'draftConfigurationReady',configured,'subscriptionEligible',eligible,'configurationReady',configured and eligible,
    'simulationOnly',true,'productionActivationApproved',false,'publicGoLiveEnabled',false,
    'platformGates',jsonb_build_array('TASK1_RECOVERY_NOT_VERIFIED','TASK5_PROVIDER_ACCEPTANCE_REQUIRED','TASK7_RUNTIME_AND_RECOVERY_NOT_VERIFIED','DOMAIN_DNS_TLS_NOT_VERIFIED','STORAGE_PERMISSIONS_NOT_VERIFIED'),
    'message','Draft validation cannot approve production activation; existing resource setup and independent platform/provider gates remain required.');
end $$;

create or replace function saas_control.subscription_projection(tid uuid) returns jsonb language sql stable
set search_path=pg_catalog,saas_control as $$
  select jsonb_build_object('tenantId',s.tenant_id,'contractId',s.contract_id,'status',
    case when s.status in('cancelled','suspended','pending_payment') then s.status
      when clock_timestamp()<s.period_ends_at then s.status
      when clock_timestamp()<s.grace_ends_at then 'grace' else 'expired' end,
    'recordedStatus',s.status,'trialEndsAt',s.trial_ends_at,'periodEndsAt',s.period_ends_at,'graceEndsAt',s.grace_ends_at,
    'paymentHistory',(select coalesce(jsonb_agg(jsonb_build_object('invoiceId',p.invoice_id,
      'amountMinor',p.amount_minor,'currency',p.currency,'status',p.status,'createdAt',p.created_at)
      order by p.created_at desc,p.id) ,'[]'::jsonb) from saas_control.payment_evidence p where p.tenant_id=s.tenant_id),
    'contract',c.snapshot,'providerMode','mock_test','productionBillingEnabled',false)
  from saas_control.subscriptions s join saas_control.contracts c on c.id=s.contract_id where s.tenant_id=tid
$$;
