-- Existing owner assignments stay in hotel_staff_access. Only explicit overrides
-- are stored. This migration does not update any employee, session or release.
set local lock_timeout='3s';
set local statement_timeout='30s';
do $pre$
begin
  if current_user<>'postgres' or
    (select count(*) from pg_roles where rolname in ('saas_control_owner','app_auth_rpc_owner')
     and not(rolcanlogin or rolsuper or rolbypassrls or rolcreaterole or rolcreatedb))<>2 or
    exists(select from pg_auth_members where roleid in ('saas_control_owner'::regrole,'app_auth_rpc_owner'::regrole)
      and (inherit_option or set_option or grantor=current_user::regrole)) or
    has_schema_privilege('app_auth_rpc_owner','public','create') or
    not exists(select from pg_proc where oid='saas_control.execute(uuid,bigint,text,jsonb,text,text)'::regprocedure
      and proowner='saas_control_owner'::regrole and prosecdef) or
    not exists(select from pg_proc where oid='public.task4_resolve_auth_principal(text,bigint)'::regprocedure
      and proowner='app_auth_rpc_owner'::regrole and not prosecdef)
  then raise exception 'Unexpected control or auth role'; end if;
  grant app_auth_rpc_owner,saas_control_owner to postgres with admin false, inherit false, set true granted by postgres;
  grant create on schema public to app_auth_rpc_owner;
end $pre$;
grant select(display_name,access_profile,kds_role,department) on public.hotel_staff_access to saas_control_owner;

set local role saas_control_owner;
alter table saas_control.tenant_lifecycle add column staff_task_rules jsonb not null
 default '{"roles":{},"staff":{}}'::jsonb;

-- Same conservative fallback as utils/staff-jobs for employees predating job profiles.
create function saas_control.staff_job(profile jsonb,kds text,department text)
returns text language sql immutable set search_path=pg_catalog as $$
 select coalesce(profile->>'job',case when kds='kitchen' then 'kitchen' when kds='expo' then 'waiter'
   when kds='manager' then 'manager' when department='restaurant' then 'waiter'
   when department='kitchen' then 'kitchen' else 'receptionist' end)
$$;
revoke all on function saas_control.staff_job(jsonb,text,text) from public;
grant execute on function saas_control.staff_job(jsonb,text,text) to app_auth_rpc_owner;

-- Auth sees only the two applicable rule sets, never the directory or PINs.
create function saas_control.staff_rule_projection(tid uuid,pid bigint,actor bigint,job text)
returns jsonb language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('role',coalesce(l.staff_task_rules#>array['roles',job],'{}'::jsonb),
  'member',coalesce(l.staff_task_rules#>array['staff',actor::text],'{}'::jsonb))
 from saas_control.tenant_lifecycle l where l.tenant_id=tid and l.property_id=pid
$$;
revoke all on function saas_control.staff_rule_projection(uuid,bigint,bigint,text) from public,anon,authenticated,app_tenant_runtime;
grant execute on function saas_control.staff_rule_projection(uuid,bigint,bigint,text) to app_auth_rpc_owner;

create function saas_control.team_rule_context()
returns jsonb language sql stable security definer set search_path=pg_catalog as $$
 select l.staff_task_rules from saas_control.tenant_lifecycle l
 where l.tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
   and l.property_id=nullif(current_setting('app.property_id',true),'')::bigint
$$;
revoke all on function saas_control.team_rule_context() from public,anon,authenticated;
grant execute on function saas_control.team_rule_context() to app_tenant_runtime;

create function saas_control.staff_access_panel(sid uuid,sv bigint,tid uuid,pid bigint)
returns jsonb language plpgsql security definer set search_path=pg_catalog,saas_control as $$
declare d jsonb;
begin
  perform saas_control.authorize(sid,sv,'tenants.get',tid);
  perform saas_control.authorize(sid,sv,'onboarding.save',tid);
  perform saas_control.authorize(sid,sv,'lifecycle.transition',tid);
  select jsonb_build_object('rules',l.staff_task_rules,'tenantId',tid,'propertyId',pid::text,
   'model',l.business_type,'revision',l.revision,'members',coalesce((
    select jsonb_agg(jsonb_build_object('id',a.id::text,'name',a.display_name,'role',a.role,
     'active',a.is_active,'kds_role',a.kds_role,'access_profile',a.access_profile,'department',a.department)
     order by a.id) from public.hotel_staff_access a
    where a.tenant_id=tid and a.property_id=pid and a.role='staff'
   ),'[]'::jsonb)) into d from saas_control.tenant_lifecycle l
   where l.tenant_id=tid and l.property_id=pid and l.state='approved_for_test';
  if d is null then perform saas_control.fail('TASK8_STAFF_SCOPE_DENIED'); end if;
  return d||jsonb_build_object('etag',saas_control.digest(d));
end $$;
revoke all on function saas_control.staff_access_panel(uuid,bigint,uuid,bigint) from public,anon,authenticated;
grant execute on function saas_control.staff_access_panel(uuid,bigint,uuid,bigint) to app_tenant_runtime;

-- Called only after the existing authorize, idempotency and one-use proof checks.
create function saas_control.change_staff_rules(sid uuid,sv bigint,tid uuid,payload jsonb)
returns jsonb language plpgsql set search_path=pg_catalog,saas_control as $$
declare c jsonb:=payload->'staffAccess'; pid bigint:=(c->>'propertyId')::bigint;
 job text:=c->>'job'; member text:=c->>'staffId'; rules jsonb:=c->'rules';
 target text[]; prior jsonb; saved jsonb; panel jsonb; config jsonb; rev bigint;
begin
 perform saas_control.shape(payload,array['tenantId','reason','staffAccess']);
 perform saas_control.shape(c,array['propertyId','job','etag','rules'],array['staffId']);
 if length(btrim(coalesce(payload->>'reason',''))) not between 8 and 500 or
    job is null or job not in ('manager','cashier','kitchen','receptionist','waiter')
    or jsonb_typeof(rules) is distinct from 'object' or
    (c ? 'staffId' and (member is null or member !~ '^[1-9][0-9]{0,18}$'))
 then perform saas_control.fail('TASK8_INPUT_INVALID'); end if;
 if exists(select from jsonb_each(rules) t where jsonb_typeof(t.value)<>'boolean' or
    t.key not in ('rooms','book','advance','stays','roomPay','roomCheckout','service',
      'orders','take','prepare','serve','cancel','bill','collect','support','reservations','reports')
    or (t.key in ('roomPay','roomCheckout') and job<>'receptionist'))
 then perform saas_control.fail('TASK8_INPUT_INVALID'); end if;

 perform 1 from saas_control.tenant_lifecycle l where l.tenant_id=tid and l.property_id=pid for update;
 panel:=saas_control.staff_access_panel(sid,sv,tid,pid);
 if panel->>'etag' is distinct from c->>'etag' then perform saas_control.fail('TASK8_REVISION_CONFLICT'); end if;
 config:=panel->'rules';
 if member is not null then
   if not exists(select from jsonb_array_elements(panel->'members') a where a->>'id'=member
      and saas_control.staff_job(nullif(a->'access_profile','null'::jsonb),a->>'kds_role',a->>'department')=job)
     then perform saas_control.fail('TASK8_STAFF_SCOPE_DENIED'); end if;
   target:=array['staff',member];
   saved:=jsonb_build_object('job',job,'rules',rules);
 else
   target:=array['roles',job];
   saved:=rules;
 end if;
 prior:=config#>target;
 if rules='{}'::jsonb then saved:=null; end if;
 if prior is not distinct from saved then perform saas_control.fail('TASK8_REVISION_CONFLICT'); end if;
 update saas_control.tenant_lifecycle set
   staff_task_rules=case when saved is null then config #- target else jsonb_set(config,target,saved) end,
   revision=revision+1,updated_at=clock_timestamp() where tenant_id=tid and property_id=pid returning revision into rev;
 return jsonb_build_object('tenantId',tid,'propertyId',pid::text,'revision',rev,'action','staffPermissions',
   'job',job,'staffId',member,'previous',prior,'current',saved);
end $$;
revoke all on function saas_control.change_staff_rules(uuid,bigint,uuid,jsonb) from public,anon,authenticated,app_tenant_runtime;

do $route$
declare src text:=pg_get_functiondef('saas_control.execute(uuid,bigint,text,jsonb,text,text)'::regprocedure);
 anchor text:=$s$if operation='lifecycle.transition' and payload ? 'enrollment' then$s$;
begin
 if array_length(string_to_array(src,anchor),1)<>2 or position('change_staff_rules' in src)>0
 then raise exception 'Unexpected command dispatcher'; end if;
 execute replace(src,anchor,$b$if operation='lifecycle.transition' and payload ? 'staffAccess' then
    result:=saas_control.change_staff_rules(session_uuid,session_version,tid,payload);
    before_data:=jsonb_build_object('rules',result->'previous');
    after_data:=(result-'previous')||jsonb_build_object('reason',payload->>'reason');
  els$b$||anchor);
end $route$;
reset role;

set local role app_auth_rpc_owner;
do $projection$
declare src text:=pg_get_functiondef('public.task4_resolve_auth_principal(text,bigint)'::regprocedure);
 anchor text:=$s$'access_profile', staff_user.access_profile,$s$;
begin
 if array_length(string_to_array(src,anchor),1)<>2 or position('staff_rule_projection' in src)>0
 then raise exception 'Unexpected principal projection'; end if;
 execute replace(src,anchor,anchor||$b$
      'staff_rules',case when staff_user.role='staff' then
        saas_control.staff_rule_projection(staff_user.tenant_id,staff_user.property_id,staff_user.id,
          saas_control.staff_job(staff_user.access_profile,staff_user.kds_role,staff_user.department)) end,$b$);
end $projection$;

-- End only sessions of the selected employee or job. No owner, other job,
-- property or historical assignment is edited by this trigger.
create function public.staff_rules_changed() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare a record; personal text[]; shared text[];
begin
 if tg_table_schema<>'saas_control' or tg_table_name<>'tenant_lifecycle' then raise exception 'Unexpected scope'; end if;
 for a in select s.id,saas_control.staff_job(s.access_profile,s.kds_role,s.department) as job
  from public.hotel_staff_access s where s.tenant_id=new.tenant_id and s.property_id=new.property_id
    and s.role='staff' and s.is_active order by s.id
 loop
   personal:=array['staff',a.id::text]; shared:=array['roles',a.job];
   if (old.staff_task_rules#>personal) is distinct from (new.staff_task_rules#>personal)
    or (old.staff_task_rules#>shared) is distinct from (new.staff_task_rules#>shared) then
    perform public.task4_revoke_principal_sessions('hotel_staff',a.id,'role_changed',null);
   end if;
 end loop;
 return new;
end $$;
revoke all on function public.staff_rules_changed() from public,anon,authenticated,service_role,app_tenant_runtime;
grant execute on function public.staff_rules_changed() to saas_control_owner;
reset role;
set local role saas_control_owner;
create trigger staff_task_rules_changed after update of staff_task_rules on saas_control.tenant_lifecycle
 for each row when(old.staff_task_rules is distinct from new.staff_task_rules)
 execute function public.staff_rules_changed();
reset role;
set local role app_auth_rpc_owner;
revoke execute on function public.staff_rules_changed() from saas_control_owner;
reset role;
revoke create on schema public from app_auth_rpc_owner;
revoke app_auth_rpc_owner,saas_control_owner from postgres granted by postgres restrict;
-- Recovery: keep the migration and effective access checks in place. Revert
-- affected role/employee overrides to Default in the dashboard if needed.
-- Never remove the projection while any access restrictions are configured.
