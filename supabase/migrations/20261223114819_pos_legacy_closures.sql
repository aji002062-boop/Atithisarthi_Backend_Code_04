-- No backfill. Only an explicit, authenticated and audited closure releases a paid legacy root.
create table public.pos_legacy_closures (
  tenant_id uuid not null, property_id bigint not null, hotel_slug text not null,
  order_id bigint not null references public.orders(id), request_id uuid not null,
  actor_id bigint not null, recorded_at timestamptz not null default statement_timestamp(),
  table_number text not null, prior_status text not null, prior_kitchen text,
  prior_version bigint not null, amount_minor bigint not null check (amount_minor>0),
  reason text not null check (length(btrim(reason)) between 8 and 300),
  request_hash text not null, primary key(tenant_id,property_id,order_id)
);
create index pos_legacy_request on public.pos_legacy_closures(tenant_id,property_id,request_id);
alter table public.pos_legacy_closures enable row level security;
revoke all on public.pos_legacy_closures from public,anon,authenticated,service_role,app_tenant_runtime;
grant select,insert on public.pos_legacy_closures to app_tenant_runtime;
create policy pos_legacy_scope on public.pos_legacy_closures for all to app_tenant_runtime
  using (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
     and property_id=nullif(current_setting('app.property_id',true),'')::bigint)
  with check (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
     and property_id=nullif(current_setting('app.property_id',true),'')::bigint);

create or replace function public.is_dine_in_order_open(
  p_status text,
  p_kitchen_status text,
  p_payment_status text,
  p_billing_status text
)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $$
  select
    lower(btrim(coalesce(p_status, 'new'))) not in ('cancelled','legacy_closed')
    and lower(btrim(coalesce(p_kitchen_status, ''))) <> 'cancelled'
    and not (
      (
        lower(btrim(coalesce(p_status, ''))) = 'completed'
        or lower(btrim(coalesce(p_kitchen_status, ''))) = 'served'
      )
      and lower(btrim(coalesce(p_payment_status, 'unpaid'))) = 'paid'
      and lower(btrim(coalesce(p_billing_status, 'not_billed'))) = 'billed'
    )
    and (
      lower(btrim(coalesce(p_status, 'new'))) in ('new', 'confirmed', 'preparing')
      or lower(btrim(coalesce(p_kitchen_status, ''))) in ('new', 'accepted', 'preparing', 'ready', 'delayed')
      or (
        lower(btrim(coalesce(p_status, ''))) = 'completed'
        and (
          lower(btrim(coalesce(p_payment_status, 'unpaid'))) <> 'paid'
          or lower(btrim(coalesce(p_billing_status, 'not_billed'))) <> 'billed'
        )
      )
    );
$$;

-- Preserve the original kitchen, billing and tender evidence. Never turn an accepted ticket
-- into a fictitious served ticket. Never allow a later stage change to reopen the table.
create function public.guard_pos_legacy_closure() returns trigger
language plpgsql security invoker set search_path = pg_catalog,public as $guard$
begin
  if tg_op <> 'UPDATE' or old.status='legacy_closed' then
    raise exception using errcode='23514',message='LEGACY_CLOSURE_LOCKED';
  end if;
  if current_user <> 'app_tenant_runtime' or
    old.status not in ('new','confirmed','preparing','completed') or
    old.order_type is distinct from 'dine-in' or old.order_source is distinct from 'staff' or
    old.parent_order_id is not null or old.financial_snapshot_version is not null or
    old.payment_status is distinct from 'paid' or old.paid_at is null or
    old.billing_status is distinct from 'not_billed' or old.bill_number is not null or old.billed_at is not null or
    old.payment_gateway is not null or old.gateway_payment_id is not null or old.gateway_order_id is not null or
    old.room_booking_id is not null or old.room_service_charge_to_room is true or
    new.order_version is distinct from coalesce(old.order_version,1)+1 or
    (to_jsonb(new)-'status'-'order_version') is distinct from (to_jsonb(old)-'status'-'order_version') or
    not exists(select from public.pos_legacy_closures l join public.hotel_staff_access a
      on a.tenant_id=l.tenant_id and a.property_id=l.property_id and a.hotel_slug=l.hotel_slug and a.id=l.actor_id
      where l.tenant_id=old.tenant_id and l.property_id=old.property_id and l.hotel_slug=old.hotel_slug
      and a.role='owner' and a.is_active and l.order_id=old.id and l.table_number=old.table_number
      and l.prior_version=coalesce(old.order_version,1) and l.prior_status=old.status
      and l.prior_kitchen is not distinct from old.kitchen_status) then
    raise exception using errcode='23514',message='LEGACY_CLOSURE_DENIED';
  end if;
  return new;
end;
$guard$;
revoke all on function public.guard_pos_legacy_closure() from public,anon,authenticated;
create trigger orders_legacy_transition before update on public.orders for each row
  when (old.status='legacy_closed' or new.status='legacy_closed')
  execute function public.guard_pos_legacy_closure();
create trigger orders_no_legacy_insert before insert on public.orders for each row
  when (new.status='legacy_closed') execute function public.guard_pos_legacy_closure();
-- Rollback: disable the closure routes. Keep this migration and the terminal state for
-- existing records. Do not roll back floor readers to versions that lack legacy_closed.
