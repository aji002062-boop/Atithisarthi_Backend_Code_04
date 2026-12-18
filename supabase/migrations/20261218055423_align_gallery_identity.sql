-- Move only a lagging identity forward; never recycle an existing gallery ID.
set local lock_timeout='3s';
lock table public.gallery_items in access exclusive mode;
do $$
declare
  seq regclass:=pg_get_serial_sequence('public.gallery_items','id')::regclass;
  highest bigint;
  last_written bigint;
begin
  if seq is null or seq<>'public.gallery_items_id_seq'::regclass then
    raise exception 'Unexpected gallery identity sequence';
  end if;
  select max(id) into highest from public.gallery_items;
  select last_value into last_written from public.gallery_items_id_seq;
  if highest is not null and highest>last_written then
    execute format('alter table public.gallery_items alter column id restart with %s', highest+1);
  end if;
end $$;
