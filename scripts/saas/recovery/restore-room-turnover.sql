set local lock_timeout='3s';
do $$
begin
  if exists(select from public.rooms where turnover_cleaning) then
    raise exception 'Complete automatic cleaning tasks before rollback';
  end if;
end $$;
drop trigger check_stay_room_holds on public.room_bookings;
drop function public.check_stay_room_holds();
drop trigger sync_room_turnover on public.room_housekeeping_tasks;
drop function public.sync_room_turnover_status();
alter table public.rooms drop column turnover_cleaning;
