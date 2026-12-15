-- ServeHotels. Execute atomically as the authorized migration operator (PostgreSQL 17).
-- Private demo staff only. Preserve inactive hotels, RLS, PIN validation and normal sessions.
set local lock_timeout='3s';
set local statement_timeout='30s';
do $install$
declare r name; src text; f record; scopes text; changed text; original text;
begin
 if current_user <> 'postgres' or has_schema_privilege('app_auth_rpc_owner','public','create') then raise exception 'Unexpected operator or auth privileges'; end if;
 foreach r in array array['app_auth_rpc_owner','saas_control_owner'] loop
   if not exists(select from pg_roles where rolname=r and not (rolcanlogin or rolsuper or rolbypassrls or rolcreaterole or rolcreatedb))
    or exists(select from pg_auth_members where roleid=r::regrole and (inherit_option or set_option or grantor=current_user::regrole)) then raise exception 'Review existing owner permissions'; end if;
   execute format('grant %I to postgres with admin false, inherit false, set true granted by postgres',r);
 end loop;
 -- CREATE OR REPLACE requires CREATE on the existing schema. Remove it within this transaction.
 grant create on schema public to app_auth_rpc_owner;
 if has_schema_privilege('app_auth_rpc_owner','saas_control','usage') or exists(select from pg_proc where pronamespace='saas_control'::regnamespace and has_function_privilege('app_auth_rpc_owner',oid,'execute')) then raise exception 'Review schema access first'; end if;
 -- Resolve the two reviewed rows once. A future hotel with a reused slug cannot inherit access.
 select string_agg(format('(%L::uuid,%L::bigint,%L::text)',h.tenant_id,h.id,h.slug),',') into scopes
 from public.hotels h join public.tenants t on t.id=h.tenant_id and t.tenant_key=h.slug
 join saas_control.tenant_lifecycle l on l.tenant_id=h.tenant_id and l.property_id=h.id
 where not h.is_active and t.status='active' and (h.slug,h.name,l.business_type) in
 (('serve-demo-grand','ServeHotels Demo Grand Hotel','hotel_restaurant'),('serve-demo-residency','ServeHotels Demo Residency','hotel'))
 having count(distinct h.slug)=2 and count(*)=2;
 if scopes is null or now() >= timestamptz '2027-03-15 09:40:00+00' then raise exception 'Missing demo pair or expired authorization'; end if;
 set local role saas_control_owner;
 execute format($ddl$
 create function saas_control.private_demo_eligible(tid uuid,pid bigint,slug text) returns boolean
 language sql stable security definer set search_path=pg_catalog,saas_control as $body$
   select (tid,pid,slug) in (%s)
     and clock_timestamp()<least(%L::timestamptz,timestamptz '2027-03-15 09:40:00+00')
     and exists(select from saas_control.runtime_config where enabled and not production_activation and provider_mode='mock_test')
     and exists(select from saas_control.tenant_lifecycle l join saas_control.subscriptions s on s.tenant_id=l.tenant_id
       join saas_control.contracts c on c.id=s.contract_id and c.tenant_id=l.tenant_id
       where l.tenant_id=tid and l.property_id=pid and l.state='approved_for_test'
         and saas_control.commercial_window_allowed(s.status,s.period_ends_at,s.grace_ends_at,clock_timestamp()))
 $body$
 $ddl$,scopes,now()+interval '90 days');
 revoke all on function saas_control.private_demo_eligible(uuid,bigint,text) from public,anon,authenticated,service_role,app_tenant_runtime;
 grant usage on schema saas_control to app_auth_rpc_owner;
 grant execute on function saas_control.private_demo_eligible(uuid,bigint,text) to app_auth_rpc_owner;
 reset role;
 for f in select * from (values
 ('public.task4_get_staff_login_candidates(text)','app_auth_rpc_owner','efe8859cf914ceb3fd7f88d059beaa74','hotel'),
 ('public.task4_resolve_auth_principal(text,bigint)','app_auth_rpc_owner','72b91fc2e40f64d2c3bdaf36c1738267','hotel'),
 ('saas_control.can_use(uuid,bigint,uuid,bigint,text,text)','saas_control_owner','8b88e76a47c1ffa415543c89f95eea47','h')
 ) x(sig,owner_name,fingerprint,alias_name) loop
   original:=case when f.alias_name='hotel' then 'hotel.is_active is true' else 'h.is_active' end;
   changed:=format('(%s or (%s.is_active is false and saas_control.private_demo_eligible(%s.tenant_id,%s.id,%s.slug)))',original,f.alias_name,f.alias_name,f.alias_name,f.alias_name);
   select pg_get_functiondef(oid) into strict src from pg_proc where oid=f.sig::regprocedure and proowner=f.owner_name::regrole
     and md5(prosrc)=f.fingerprint;
   if position(original in src)=0 then raise exception 'Unexpected function definition'; end if;
   execute format('set local role %I',f.owner_name);
   execute replace(src,original,changed);
   reset role;
   if not exists(select from pg_proc where oid=f.sig::regprocedure and md5(replace(prosrc,changed,original))=f.fingerprint) then raise exception 'Routine verification failed'; end if;
 end loop;
 revoke create on schema public from app_auth_rpc_owner;
 revoke app_auth_rpc_owner,saas_control_owner from postgres granted by postgres restrict;
 if exists(select from pg_auth_members where roleid in ('app_auth_rpc_owner'::regrole,'saas_control_owner'::regrole) and (inherit_option or set_option)) then raise exception 'Unexpected residual owner permissions'; end if;
end
$install$;
