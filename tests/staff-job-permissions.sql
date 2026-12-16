\set ON_ERROR_STOP on
create role app_auth_rpc_owner;
create role app_tenant_runtime;
create role anon;
create role authenticated;
create role service_role;
create table public.hotel_staff_access(id bigint primary key,role text,kds_role text,department text);
insert into public.hotel_staff_access values(1,'owner','manager',null),(2,'staff','expo','restaurant');
grant select(id,role,kds_role) on public.hotel_staff_access to app_auth_rpc_owner;
create table public.revoked(id bigint, reason text);
grant insert on public.revoked to app_auth_rpc_owner;
create function public.task4_revoke_principal_sessions(text,bigint,text,uuid) returns void language sql as 'insert into public.revoked values($2,$3)';
create function public.task4_resolve_auth_principal(text,bigint) returns jsonb language sql as $$
 select jsonb_build_object('kds_role', staff_user.kds_role, 'role', staff_user.role)
 from public.hotel_staff_access staff_user where id=$2
$$;
alter function public.task4_resolve_auth_principal(text,bigint) owner to app_auth_rpc_owner;
begin;
\ir ../supabase/migrations/20261216071500_staff_job_permissions.sql
commit;
update public.hotel_staff_access set access_profile='{"job":"waiter","rights":["orders","serve"]}' where id=2;
update public.hotel_staff_access set access_profile='{"job":"waiter","rights":["orders"]}' where id=2;
update public.hotel_staff_access set access_profile=access_profile where id=2;
do $test$
begin
 if (select count(*) from public.revoked where id=2)<>2 then raise exception 'revocation'; end if;
 if exists(select from public.revoked where id<>2) then raise exception 'wrong employee'; end if;
 if public.task4_resolve_auth_principal('hotel_staff',2)->'access_profile'->'rights' is distinct from '["orders"]'::jsonb then raise exception 'rights'; end if;
 begin
 update public.hotel_staff_access set access_profile='{"job":"manager","rights":["orders"]}' where id=1;
 raise exception 'owner accepted';
 exception when check_violation then null;
 end;
end
$test$;
begin;
\ir ../supabase/migrations/20261216080000_receptionist_room_rights.sql
update public.hotel_staff_access set access_profile='{"job":"receptionist","rights":["rooms","book","advance","stays","service","orders","take","prepare","serve","cancel","bill","collect","support","reservations","reports","roomPay","roomCheckout"]}' where id=2;
do $test$
begin
 begin
  update public.hotel_staff_access set access_profile='{"job":"waiter","rights":["rooms","roomCheckout"]}' where id=2;
  raise exception 'wrong job accepted';
 exception when check_violation then null;
 end;
 begin
  update public.hotel_staff_access set access_profile='{"job":"receptionist","rights":["roomPay"]}' where id=2;
  raise exception 'missing rooms prerequisite';
 exception when check_violation then null;
 end;
end
$test$;
update public.hotel_staff_access set access_profile='{"job":"receptionist","rights":["rooms"]}' where id=2;
\ir ../scripts/saas/recovery/restore-receptionist-room-rights.sql
commit;
\ir ../scripts/saas/recovery/restore-staff-job-permissions.sql
select public.task4_resolve_auth_principal('hotel_staff',2);
