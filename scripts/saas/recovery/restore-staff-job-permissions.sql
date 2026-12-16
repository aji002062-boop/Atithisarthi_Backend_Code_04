-- Roll back application first. Preserve assignments for recovery. Do not drop live staff data.
begin;
drop trigger staff_access_profile_changed on public.hotel_staff_access;
drop function public.revoke_changed_staff_access();
do $patch$
declare
  original text := pg_get_functiondef('public.task4_resolve_auth_principal(text,bigint)'::regprocedure);
  extension text := ' ''department'', staff_user.department, ''access_profile'', staff_user.access_profile,';
begin
  if position(extension in original)=0 then raise exception 'Staff projection changed'; end if;
  execute replace(original,extension,'');
end
$patch$;
alter table public.hotel_staff_access rename column access_profile to archived_access_profile;
alter table public.hotel_staff_access rename constraint staff_access_profile_valid to archived_staff_access_profile_valid;
commit;
