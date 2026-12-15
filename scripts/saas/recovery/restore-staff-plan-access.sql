-- Recovery only. Stop application traffic first. Apply in a single migration transaction.
-- Restrict rollback to the precise hosted release verified on 15 December 2026.
do $version$
begin
  if (select array_agg(md5(replace(prosrc, chr(13), '')) order by proname) from pg_catalog.pg_proc
        where pronamespace='saas_control'::regnamespace and proowner='saas_control_owner'::regrole
        and proname in ('can_use','limit_cancelled_access','readiness','subscription_projection'))
      is distinct from array['8b88e76a47c1ffa415543c89f95eea47','7c01b855e11b7e7cdb9f591e9b86befd','19b177695eebd1a55d40a9d8c607d886','4f8b3b6d8265fa29f7cf65100bb0027f']
      or not exists(select 1 from pg_catalog.pg_trigger where tgname='limit_cancelled_access'
        and tgrelid='saas_control.subscriptions'::regclass
        and tgfoid='saas_control.limit_cancelled_access()'::regprocedure and tgenabled='O') then
    raise exception 'Unexpected staff_plan_access installation. Review before recovery.';
  end if;
end $version$;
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
    raise exception 'Missing C15 owner';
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
set local role saas_control_owner;
drop trigger limit_cancelled_access on saas_control.subscriptions;
drop function saas_control.limit_cancelled_access();
create or replace function saas_control.can_use(session_uuid uuid, session_version bigint, tenant_uuid uuid, property_bigint bigint,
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
create or replace function saas_control.readiness(tid uuid) returns jsonb language plpgsql stable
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
create or replace function saas_control.subscription_projection(tid uuid) returns jsonb language sql stable
set search_path=pg_catalog,saas_control as $$
  select jsonb_build_object('tenantId',s.tenant_id,'contractId',s.contract_id,'status',
    case when s.status in('cancelled','suspended','pending_payment') then s.status
      when clock_timestamp()<s.period_ends_at then s.status
      when clock_timestamp()<s.grace_ends_at then 'grace' else 'expired' end,
    'recordedStatus',s.status,'trialEndsAt',s.trial_ends_at,'periodEndsAt',s.period_ends_at,'graceEndsAt',s.grace_ends_at,
    'contract',c.snapshot,'providerMode','mock_test','productionBillingEnabled',false)
  from saas_control.subscriptions s join saas_control.contracts c on c.id=s.contract_id where s.tenant_id=tid
$$;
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
