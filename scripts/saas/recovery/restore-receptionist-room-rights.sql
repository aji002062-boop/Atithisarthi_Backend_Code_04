-- First revoke both optional rights in Manage staff for every affected receptionist.
-- A remaining grant aborts rollback so the previous server cannot see unknown rights.
do $guard$
begin
  if exists (select from public.hotel_staff_access
             where (access_profile->'rights') ?| array['roomPay','roomCheckout']) then
    raise exception 'Remove receptionist room payment and checkout grants before rollback';
  end if;
end
$guard$;
-- Apply in one transaction. No changes to staff rows, grants or session triggers.
set local lock_timeout='3s';
set local statement_timeout='30s';
alter table public.hotel_staff_access drop constraint staff_access_profile_valid,
  add constraint staff_access_profile_valid check (access_profile is null or (
    role='staff' and jsonb_typeof(access_profile)='object' and access_profile ?& array['job','rights']
    and jsonb_typeof(access_profile->'job')='string'
    and access_profile->>'job' in ('receptionist','cashier','waiter','kitchen','manager')
    and jsonb_typeof(access_profile->'rights')='array'
    and jsonb_array_length(access_profile->'rights') between 1 and 16
  ));
