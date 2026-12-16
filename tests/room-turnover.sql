\set ON_ERROR_STOP on
begin;
set local time zone 'UTC';
create role anon;
create role authenticated;
create table public.rooms(id int primary key,tenant_id int,property_id int,hotel_slug text,status text,is_active boolean);
create table public.room_bookings(id int primary key,tenant_id int,property_id int,hotel_slug text,room_id int,booking_status text,check_in_date date,check_out_date date);
create table public.room_maintenance(room_id int,hotel_slug text,status text,start_at timestamptz,end_at timestamptz);
create table public.room_housekeeping_tasks(id int primary key,tenant_id int,property_id int,hotel_slug text,room_id int,status text);
insert into public.rooms values(1,1,1,'a','available',true),(2,2,2,'b','available',true),(3,1,1,'a','cleaning',true);
insert into public.room_bookings values(1,1,1,'a',1,'confirmed',current_date,current_date+1);
\ir ../supabase/migrations/20261216123000_room_turnover_and_extension.sql
do $$
begin
 insert into public.room_housekeeping_tasks values(1,1,1,'a',1,'dirty'),(2,1,1,'a',1,'cleaning'),(3,1,1,'a',3,'dirty');
 assert (select status='cleaning' and turnover_cleaning from public.rooms where id=1);
 assert (select status='available' from public.rooms where id=2);
 begin
   update public.room_bookings set booking_status='checked_in' where id=1;
   raise exception 'dirty room accepted';
 exception when others then if sqlerrm<>'ROOM_CLEANING_REQUIRED' then raise;end if;end;
 update public.room_housekeeping_tasks set status='clean' where id in (1,3);
 assert (select status='cleaning' from public.rooms where id=1);
 assert (select status='cleaning' and not turnover_cleaning from public.rooms where id=3);
 update public.room_housekeeping_tasks set status='inspected' where id=2;
 assert (select status='available' from public.rooms where id=1);
 update public.room_bookings set booking_status='checked_in' where id=1;
 insert into public.room_maintenance values (1,'a','open',current_date+2,current_date+5);
 update public.room_bookings set check_out_date=current_date+2 where id=1;
 begin
   update public.room_bookings set check_out_date=current_date+3 where id=1;
   raise exception 'blocked dates accepted';
 exception when others then if sqlerrm<>'ROOM_MAINTENANCE_CONFLICT' then raise;end if;end;
 assert (select check_out_date=current_date+2 from public.room_bookings where id=1);
 update public.room_maintenance set status='completed';
 update public.room_bookings set check_out_date=current_date+3 where id=1;
 update public.room_bookings set booking_status='checked_out' where id=1;
 insert into public.room_housekeeping_tasks values(4,1,1,'a',1,'dirty');
 update public.rooms set status='maintenance' where id=1;
 update public.room_housekeeping_tasks set status='clean' where id=4;
 assert (select status='maintenance' and not turnover_cleaning from public.rooms where id=1);
end $$;
\ir ../scripts/saas/recovery/restore-room-turnover.sql
rollback;
