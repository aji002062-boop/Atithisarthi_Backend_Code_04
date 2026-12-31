-- Additive. Do not remove the login guard or this schema while any factor is enrolled.
set local lock_timeout='3s';
set local statement_timeout='30s';
do $gate$
begin
 if current_user <> 'postgres' or not exists(select from pg_roles where rolname='app_auth_rpc_owner'
  and not (rolcanlogin or rolsuper or rolbypassrls or rolcreaterole or rolcreatedb))
  or exists(select from pg_auth_members where roleid='app_auth_rpc_owner'::regrole and
    (inherit_option or set_option or grantor=current_user::regrole))
 then raise exception 'Unexpected auth owner or operator'; end if;
 grant app_auth_rpc_owner to postgres with admin false,inherit false,set true granted by postgres;
end $gate$;
create schema founder_private authorization app_auth_rpc_owner;
set local role app_auth_rpc_owner;
revoke all on schema founder_private from public,anon,authenticated,service_role;
grant usage on schema founder_private to app_tenant_runtime;
reset role;
grant update(password_hash) on public.admin_users to app_auth_rpc_owner;
create policy founder_own_password on public.admin_users for update to app_auth_rpc_owner
 using (id=nullif(current_setting('founder.actor',true),'')::bigint and is_active)
 with check (id=nullif(current_setting('founder.actor',true),'')::bigint and is_active);
set local role app_auth_rpc_owner;
create table founder_private.factors (
 actor bigint primary key, secret text, pending text, pending_session uuid, pending_until timestamptz,
 enabled_at timestamptz, last_step bigint not null default -1, codes text[] not null default '{}',
 attempts int not null default 0 check(attempts between 0 and 5), blocked_until timestamptz,
 check ((secret is null)=(enabled_at is null)), check(cardinality(codes)<=10)
);
alter table founder_private.factors enable row level security;
alter table founder_private.factors force row level security;
create policy own_factor on founder_private.factors to app_auth_rpc_owner
 using (actor=nullif(current_setting('founder.actor',true),'')::bigint)
 with check (actor=nullif(current_setting('founder.actor',true),'')::bigint);
revoke all on founder_private.factors from public,anon,authenticated,service_role,app_tenant_runtime;

-- Serialize session issuance and changes per administrator. The login route
-- checks the password first and supplies its exact stored version as a fence.
create function founder_private.security(uid bigint,sid uuid,sv bigint,ph text,op text,arg jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog,founder_private as $fn$
declare
 f founder_private.factors; t timestamptz; affected int:=0; counter bigint; recovery text;
 login boolean:=sid is null; ev text:='credential_change'; result jsonb:='{}';
begin
 if uid is null or op is null or op not in ('status','inspect','fail','stage','activate','login','codes','disable','password','revoke','others')
  or (login and op not in ('inspect','fail','login')) or (not login and op='login') then raise insufficient_privilege;end if;
 perform pg_advisory_xact_lock(hashtextextended('founder/'||uid,0));
 perform set_config('founder.actor',uid::text,true);
 t:=clock_timestamp();
 if not exists(select from public.admin_users a where a.id=uid and a.is_active
    and (op='status' or a.password_hash=ph)) then raise insufficient_privilege; end if;
 if not login and not exists(select from public.auth_sessions s where s.id=sid and s.version=sv
    and s.admin_user_id=uid and s.principal_type='platform_admin' and s.revoked_at is null
    and s.refresh_expires_at>t and s.latest_access_expires_at>t for update)
 then raise insufficient_privilege; end if;
 select * into f from founder_private.factors where actor=uid for update;
 if op='status' then
   return jsonb_build_object('enabled',f.secret is not null,'enabledAt',f.enabled_at,'remaining',coalesce(cardinality(f.codes),0),
    'sessions',coalesce((select jsonb_agg(jsonb_build_object(
       'ref',encode(sha256(convert_to(s.id::text,'UTF8')),'hex'),'current',s.id=sid,
       'started',s.created_at,'lastSeen',s.last_seen_at,'expires',s.refresh_expires_at)
       order by (s.id=sid) desc,s.last_seen_at desc) from public.auth_sessions s
       where s.principal_type='platform_admin' and s.admin_user_id=uid and s.revoked_at is null
       and s.refresh_expires_at>t),'[]'::jsonb));
 end if;
 if f.blocked_until>t then return '{"blocked":true}'; end if;
 if op='inspect' then
  return jsonb_build_object('secret',f.secret,'pending',case when f.pending_session=sid and f.pending_until>t then f.pending end);
 end if;
 if op='fail' then
  update founder_private.factors set attempts=case when attempts>=4 then 0 else attempts+1 end,
    blocked_until=case when attempts>=4 then t+interval '10 minutes' end where actor=uid;
  insert into public.auth_security_events(event_type,outcome,principal_type,principal_id,session_id,safe_context)
   values('privileged_denied','failure','platform_admin',uid,sid,'{"action":"factor_failed"}');
  return '{"invalid":true}';
 end if;
 if op='stage' then
  if f.secret is not null or length(coalesce(arg->>'pending','')) not between 30 and 256 then raise insufficient_privilege;end if;
  insert into founder_private.factors(actor,pending,pending_session,pending_until)
   values(uid,arg->>'pending',sid,t+interval '10 minutes')
   on conflict(actor) do update set pending=excluded.pending,pending_session=sid,pending_until=excluded.pending_until;
 else
  counter:=(arg->>'step')::bigint; recovery:=arg->>'recovery';
  if op='activate' and (f.secret is not null or f.pending is null or f.pending_session is distinct from sid or f.pending_until<=t) then raise insufficient_privilege; end if;
  if op in ('codes','disable') and f.secret is null then raise insufficient_privilege; end if;
  if f.secret is not null or op='activate' then
   if recovery is not null and op<>'activate' and recovery=any(f.codes) then
    update founder_private.factors set codes=array_remove(codes,recovery),attempts=0,blocked_until=null where actor=uid;
   elsif counter is not null and counter>f.last_step and abs(counter-floor(extract(epoch from t)/30))<=1 then
    update founder_private.factors set last_step=counter,attempts=0,blocked_until=null where actor=uid;
   else
    return founder_private.security(uid,sid,sv,ph,'fail','{}');
   end if;
  end if;
  if op='login' then
   perform set_config('founder.verified',uid::text,true);
   if recovery is null then return '{"ok":true}'; end if;
   ev:='credential_change';
  elsif op in ('activate','codes') then
   if jsonb_typeof(arg->'codes') is distinct from 'array' or jsonb_array_length(arg->'codes')<>10
     or (select count(distinct v) from jsonb_array_elements_text(arg->'codes') v where v ~ '^[a-f0-9]{64}$')<>10 then raise insufficient_privilege;end if;
   update founder_private.factors set secret=coalesce(secret,pending),enabled_at=coalesce(enabled_at,t),
     pending=null,pending_session=null,pending_until=null,codes=array(select jsonb_array_elements_text(arg->'codes')) where actor=uid;
  elsif op='disable' then
   delete from founder_private.factors where actor=uid;
  elsif op='password' then
   if length(coalesce(arg->>'hash',''))<>60 or left(arg->>'hash',4) not in ('$2b$','$2a$') then raise insufficient_privilege;end if;
   update public.admin_users set password_hash=arg->>'hash' where id=uid and is_active and password_hash=ph;
   if not found then raise insufficient_privilege; end if;
  elsif op in ('revoke','others') then ev:='session_revoke';
  end if;
  if not login then
   update public.auth_sessions s set revoked_at=t,revoke_reason=case when op='password' then 'credential_changed' else 'security_change' end,version=version+1
    where s.principal_type='platform_admin' and s.admin_user_id=uid and s.revoked_at is null and s.refresh_expires_at>t
    and (op='password' or s.id<>sid) and (op<>'revoke' or encode(sha256(convert_to(s.id::text,'UTF8')),'hex')=arg->>'ref');
   get diagnostics affected=row_count;
   if op='revoke' and affected=0 then raise insufficient_privilege;end if;
  end if;
 end if;
 insert into public.auth_security_events(event_type,outcome,principal_type,principal_id,session_id,safe_context)
  values(ev,'success','platform_admin',uid,sid,jsonb_build_object('action',case when login then 'recovery_used' else op end,'revoked',affected));
 return jsonb_build_object('ok',true,'revoked',affected);
end $fn$;
revoke all on function founder_private.security(bigint,uuid,bigint,text,text,jsonb) from public,anon,authenticated,service_role;
grant execute on function founder_private.security(bigint,uuid,bigint,text,text,jsonb) to app_tenant_runtime;
create function founder_private.guard_login() returns trigger language plpgsql security definer set search_path=pg_catalog,founder_private as $guard$
begin
 perform pg_advisory_xact_lock(hashtextextended('founder/'||new.admin_user_id,0));
 perform set_config('founder.actor',new.admin_user_id::text,true);
 if current_setting('founder.verified',true) is distinct from new.admin_user_id::text and
   exists(select from founder_private.factors where actor=new.admin_user_id and secret is not null)
 then raise insufficient_privilege; end if;
 return new;
end $guard$;
revoke all on function founder_private.guard_login() from public,anon,authenticated,service_role,app_tenant_runtime;
grant usage on schema founder_private to postgres;
grant execute on function founder_private.guard_login() to postgres;
reset role;
create trigger founder_session_guard before insert on public.auth_sessions for each row
 when (new.principal_type='platform_admin') execute function founder_private.guard_login();
set local role app_auth_rpc_owner;
revoke execute on function founder_private.guard_login() from postgres;
revoke usage on schema founder_private from postgres;
reset role;
revoke app_auth_rpc_owner from postgres granted by postgres restrict;
