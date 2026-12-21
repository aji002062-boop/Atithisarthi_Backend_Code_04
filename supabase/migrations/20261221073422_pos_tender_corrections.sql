-- Append-only corrections to manual tender allocation. No original payments or invoices are changed.
create table public.pos_tender_corrections (
  tenant_id uuid not null,
  property_id bigint not null,
  hotel_slug text not null,
  order_id bigint not null,
  revision integer not null check (revision > 0),
  request_id uuid not null,
  request_hash text not null,
  action text not null check (action in ('correct','reverse')),
  actor_id bigint not null,
  actor_name text not null,
  reason text not null check (length(trim(reason)) between 4 and 300),
  before_parts jsonb not null check (jsonb_typeof(before_parts)='array' and jsonb_array_length(before_parts) between 1 and 4),
  after_parts jsonb not null check (jsonb_typeof(after_parts)='array' and jsonb_array_length(after_parts) between 1 and 4),
  recorded_at timestamptz not null default clock_timestamp(),
  primary key(tenant_id,property_id,order_id,revision),
  unique(tenant_id,property_id,request_id),
  foreign key(tenant_id,property_id,order_id) references public.pos_collections(tenant_id,property_id,order_id)
);
alter table public.pos_tender_corrections enable row level security;
revoke all on public.pos_tender_corrections from public,anon,authenticated,service_role,app_tenant_runtime;
grant select,insert on public.pos_tender_corrections to app_tenant_runtime;
create policy scoped_tender_history on public.pos_tender_corrections for select to app_tenant_runtime
  using (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
     and property_id=nullif(current_setting('app.property_id',true),'')::bigint);
create policy scoped_owner_correction on public.pos_tender_corrections for insert to app_tenant_runtime
  with check (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
     and property_id=nullif(current_setting('app.property_id',true),'')::bigint
     and exists(select 1 from public.hotel_staff_access s
         where s.tenant_id=pos_tender_corrections.tenant_id and s.property_id=pos_tender_corrections.property_id
           and s.hotel_slug=pos_tender_corrections.hotel_slug and s.id=pos_tender_corrections.actor_id
           and s.role='owner' and s.is_active)
     and exists(select 1 from public.pos_collections c
         where c.tenant_id=pos_tender_corrections.tenant_id and c.property_id=pos_tender_corrections.property_id
           and c.order_id=pos_tender_corrections.order_id and c.hotel_slug=pos_tender_corrections.hotel_slug
           and c.amount_minor=(select sum((p->>'amount')::bigint) from jsonb_array_elements(after_parts) p)));
