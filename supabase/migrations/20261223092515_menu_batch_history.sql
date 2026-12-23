-- Existing dishes retain their internal keys. Optional owner codes only identify imported dishes.
set local lock_timeout='4s';
alter table public.menu_items add column catalogue_code text;
create unique index menu_import_code on public.menu_items(tenant_id,property_id,lower(catalogue_code))
 where catalogue_code is not null and is_archived is not true;
create table public.menu_batches (
  tenant_id uuid not null, property_id bigint not null, hotel_slug text not null,
  id uuid not null, actor_id bigint not null, created_at timestamptz not null default clock_timestamp(),
  operation text not null check(operation in ('import','photos','prices','undo')),
  reverses uuid, changes jsonb not null check(jsonb_typeof(changes)='array' and jsonb_array_length(changes) between 1 and 500),
  primary key(tenant_id,property_id,id),
  check ((operation='undo')=(reverses is not null)),
  foreign key(tenant_id,property_id,reverses) references public.menu_batches(tenant_id,property_id,id)
);
create unique index menu_batch_reversal on public.menu_batches(tenant_id,property_id,reverses) where reverses is not null;
create index menu_price_history on public.menu_batches(tenant_id,property_id,created_at desc,id desc) where operation in ('prices','undo');
alter table public.menu_batches enable row level security;
revoke all on public.menu_batches from public,anon,authenticated,service_role,app_tenant_runtime;
grant select, insert on public.menu_batches to app_tenant_runtime;
create policy property_scope on public.menu_batches for all to app_tenant_runtime
 using (tenant_id=(select nullif(current_setting('app.tenant_id',true),'')::uuid)
 and property_id=(select nullif(current_setting('app.property_id',true),'')::bigint))
 with check (tenant_id=(select nullif(current_setting('app.tenant_id',true),'')::uuid)
 and property_id=(select nullif(current_setting('app.property_id',true),'')::bigint));
