-- Run atomically. Keep the original function owner, ACL and triggering events.
-- Both admin_users and hotel_staff_access use this trigger. A direct reference
-- to a field absent from OLD fails during planning, even in a false AND branch.
set local lock_timeout='3s';
alter table public.hotel_staff_access add column department text
  check (department in ('front_desk','restaurant','kitchen','housekeeping','general'));
do $fix$
declare body text; original text; def text; field text; rec text;
begin
 if current_user <> 'postgres' or has_schema_privilege('app_auth_rpc_owner','public','create')
  or exists(select from pg_auth_members where roleid='app_auth_rpc_owner'::regrole and (inherit_option or set_option or grantor=current_user::regrole)) then
  raise exception 'Review auth owner privileges';
 end if;
 select prosrc,pg_get_functiondef(oid) into strict original,def from pg_proc
 where oid='public.task4_invalidate_principal_sessions_on_change()'::regprocedure
 and proowner='app_auth_rpc_owner'::regrole and prosecdef;
 body:=original;
 foreach field in array array['password_hash','pin_hash','tenant_id','property_id','hotel_slug','role','kds_role'] loop
  foreach rec in array array['old','new'] loop
   body:=replace(body,rec||'.'||field,format('(to_jsonb(%s)->%L)',rec,field));
  end loop;
 end loop;
 if md5(original) <> '75f35ca7bea61304551429d420bc1a4d' or original=body then raise exception 'Unexpected session trigger'; end if;
 grant app_auth_rpc_owner to postgres with admin false, inherit false, set true granted by postgres;
 grant create on schema public to app_auth_rpc_owner;
 set local role app_auth_rpc_owner;
 execute replace(def,original,body);
 reset role;
 revoke create on schema public from app_auth_rpc_owner;
 revoke app_auth_rpc_owner from postgres granted by postgres restrict;
 if (select prosrc from pg_proc where oid='public.task4_invalidate_principal_sessions_on_change()'::regprocedure) is distinct from body
 or exists(select from pg_auth_members where roleid='app_auth_rpc_owner'::regrole and (inherit_option or set_option)) then
  raise exception 'Trigger installation verification failed';
 end if;
end $fix$;
