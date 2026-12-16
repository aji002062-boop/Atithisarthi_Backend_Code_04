-- Lifecycle writes only. Existing holds, bookings and invoices are unchanged.
set local lock_timeout='3s';
set local statement_timeout='30s';
alter table public.rooms add column turnover_cleaning boolean not null default false;

-- A room can have an unrelated manual cleaning block. Only an automatic
-- turnover block can be released by completing the last open task.
create function public.sync_room_turnover_status() returns trigger
language plpgsql security invoker set search_path=pg_catalog as $$
declare pending boolean;
begin
  if tg_op='UPDATE' and old.status is not distinct from new.status then return new; end if;
  perform 1 from public.rooms r where r.id=new.room_id and r.hotel_slug=new.hotel_slug
    and r.tenant_id=new.tenant_id and r.property_id=new.property_id for update;
  if not found then raise exception 'HOUSEKEEPING_ROOM_SCOPE_REQUIRED'; end if;
  pending:=exists(select from public.room_housekeeping_tasks t where t.hotel_slug=new.hotel_slug
    and t.room_id=new.room_id and t.status in ('dirty','cleaning'));
  if pending then
    update public.rooms set status='cleaning',turnover_cleaning=true
      where hotel_slug=new.hotel_slug and id=new.room_id and tenant_id=new.tenant_id and property_id=new.property_id
        and status in ('available','occupied') and is_active
        and not exists(select from public.room_bookings b where b.hotel_slug=new.hotel_slug
          and b.room_id=new.room_id and b.booking_status='checked_in');
  else
    update public.rooms set status=case when status='cleaning' then 'available' else status end,
        turnover_cleaning=false
      where hotel_slug=new.hotel_slug and id=new.room_id and tenant_id=new.tenant_id and property_id=new.property_id
        and turnover_cleaning;
  end if;
  return new;
end $$;
revoke all on function public.sync_room_turnover_status() from public,anon,authenticated;
create trigger sync_room_turnover after insert or update of status on public.room_housekeeping_tasks
  for each row execute function public.sync_room_turnover_status();

-- Protect the final write in the same transaction as inventory, tax and audit.
-- An extension checks only the additional nights. Matching endpoints are free.
create function public.check_stay_room_holds() returns trigger
language plpgsql security invoker set search_path=pg_catalog as $$
declare arriving boolean; extending boolean; start_day date; current_room_status text;
begin
  arriving:=new.booking_status='checked_in' and (old.booking_status is distinct from 'checked_in' or new.room_id is distinct from old.room_id);
  extending:=new.booking_status in ('confirmed','checked_in') and new.check_out_date>old.check_out_date;
  if not (arriving or extending) then return new; end if;
  select r.status into current_room_status from public.rooms r where r.id=new.room_id and r.hotel_slug=new.hotel_slug
    and r.tenant_id=new.tenant_id and r.property_id=new.property_id for update;
  if not found then raise exception 'STAY_ROOM_SCOPE_REQUIRED'; end if;
  if arriving and (current_room_status='cleaning' or exists(
    select from public.room_housekeeping_tasks t where t.hotel_slug=new.hotel_slug and t.room_id=new.room_id
      and t.status in ('dirty','cleaning'))) then raise exception 'ROOM_CLEANING_REQUIRED'; end if;
  start_day:=case when arriving then greatest(new.check_in_date,(clock_timestamp() at time zone 'UTC')::date)
                  else old.check_out_date end;
  if current_room_status in ('maintenance','inactive') or exists(
    select from public.room_maintenance m where m.hotel_slug=new.hotel_slug and m.room_id=new.room_id
      and m.status in ('open','in_progress') and m.start_at < (new.check_out_date::timestamp at time zone 'UTC')
      and (m.end_at is null or m.end_at > (start_day::timestamp at time zone 'UTC'))
  ) then raise exception 'ROOM_MAINTENANCE_CONFLICT'; end if;
  return new;
end $$;
revoke all on function public.check_stay_room_holds() from public,anon,authenticated;
create trigger check_stay_room_holds before update of booking_status,room_id,check_out_date on public.room_bookings
  for each row execute function public.check_stay_room_holds();
