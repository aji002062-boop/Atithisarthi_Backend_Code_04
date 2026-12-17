-- To remove paise support completely, stop incoming orders, revert the
-- application, then run as a transaction ONLY before any paise snapshots
-- exist. Otherwise keep the compatible validator during code rollback.
begin;
set local lock_timeout='4s';
do $guard$
begin
  if exists (select from public.orders where totals::jsonb ? 'gstPrecision')
    or exists (select from public.order_rounds where totals_delta::jsonb ? 'gstPrecision') then
    raise exception 'Paise orders exist. Keep the backwards-compatible validator.';
  end if;
end
$guard$;

CREATE OR REPLACE FUNCTION public.task6_order_snapshot_valid(p_items jsonb, p_totals jsonb)
 RETURNS boolean
 LANGUAGE plpgsql
 IMMUTABLE PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'public'
AS $function$
declare
  item jsonb;
  quantity numeric;
  unit_price numeric;
  line_total numeric;
  item_sum numeric := 0;
  subtotal numeric;
  gst numeric;
  gst_percent numeric;
  delivery_charge numeric;
  normal_total numeric;
  payable_total numeric;
  upi_discount numeric;
  upi_discount_percent numeric;
  upi_final_total numeric;
begin
  if jsonb_typeof(p_items) <> 'array'
     or jsonb_array_length(p_items) = 0
     or jsonb_typeof(p_totals) <> 'object' then
    return false;
  end if;

  for item in select value from jsonb_array_elements(p_items)
  loop
    if jsonb_typeof(item) <> 'object' then
      return false;
    end if;

    quantity := public.task6_safe_numeric(item->>'qty');
    unit_price := public.task6_safe_numeric(item->>'price');
    line_total := public.task6_safe_numeric(item->>'lineTotal');

    if quantity is null or quantity <= 0 or trunc(quantity) <> quantity
       or unit_price is null or unit_price < 0
       or line_total is null or line_total < 0
       or round(line_total, 2) <> round(quantity * unit_price, 2) then
      return false;
    end if;

    item_sum := item_sum + round(line_total, 2);
  end loop;

  subtotal := public.task6_safe_numeric(p_totals->>'subtotal');
  gst := public.task6_safe_numeric(p_totals->>'gst');
  gst_percent := public.task6_safe_numeric(p_totals->>'gstPercent');
  delivery_charge := public.task6_safe_numeric(p_totals->>'deliveryCharge');
  normal_total := public.task6_safe_numeric(p_totals->>'normalTotal');
  payable_total := public.task6_safe_numeric(p_totals->>'total');

  if subtotal is null or subtotal < 0
     or gst is null or gst < 0
     or gst_percent is null or gst_percent < 0 or gst_percent > 100
     or delivery_charge is null or delivery_charge < 0
     or normal_total is null or normal_total < 0
     or payable_total is null or payable_total < 0
     or round(subtotal, 2) <> round(item_sum, 2)
     or round(gst, 2) <> round(subtotal * gst_percent / 100, 0)
     or round(normal_total, 2) <> round(subtotal + gst + delivery_charge, 2) then
    return false;
  end if;

  if p_totals ? 'gpayFinalTotal' or p_totals ? 'gpayDiscount' then
    upi_discount := public.task6_safe_numeric(p_totals->>'gpayDiscount');
    upi_discount_percent := public.task6_safe_numeric(p_totals->>'upiDiscountPercent');
    upi_final_total := public.task6_safe_numeric(p_totals->>'gpayFinalTotal');

    if upi_discount is null or upi_discount < 0
       or upi_discount_percent is null or upi_discount_percent < 0 or upi_discount_percent > 100
       or upi_final_total is null or upi_final_total < 0
       or round(upi_discount, 2) <> round(normal_total * upi_discount_percent / 100, 0)
       or round(upi_final_total, 2) <> round(greatest(0, normal_total - upi_discount), 2)
       or round(payable_total, 2) <> round(upi_final_total, 2) then
      return false;
    end if;
  elsif round(payable_total, 2) <> round(normal_total, 2) then
    return false;
  end if;

  return true;
exception
  when others then
    return false;
end;
$function$;

CREATE OR REPLACE FUNCTION public.merge_qr_order_totals(p_existing jsonb, p_delta jsonb)
 RETURNS jsonb
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  select coalesce(p_existing, '{}'::jsonb) || jsonb_build_object(
    'subtotal', coalesce((p_existing->>'subtotal')::numeric, 0) + coalesce((p_delta->>'subtotal')::numeric, 0),
    'gst', coalesce((p_existing->>'gst')::numeric, 0) + coalesce((p_delta->>'gst')::numeric, 0),
    'deliveryCharge', coalesce((p_existing->>'deliveryCharge')::numeric, 0) + coalesce((p_delta->>'deliveryCharge')::numeric, 0),
    'normalTotal', coalesce((p_existing->>'normalTotal')::numeric, coalesce((p_existing->>'total')::numeric, 0)) +
      coalesce((p_delta->>'normalTotal')::numeric, coalesce((p_delta->>'total')::numeric, 0)),
    'total', coalesce((p_existing->>'total')::numeric, 0) + coalesce((p_delta->>'total')::numeric, 0)
  );
$function$;

CREATE OR REPLACE FUNCTION public.replace_qr_order_totals(p_existing jsonb, p_old jsonb, p_new jsonb)
 RETURNS jsonb
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  select coalesce(p_existing, '{}'::jsonb) || jsonb_build_object(
    'subtotal', greatest(0, coalesce((p_existing->>'subtotal')::numeric, 0) - coalesce((p_old->>'subtotal')::numeric, 0) + coalesce((p_new->>'subtotal')::numeric, 0)),
    'gst', greatest(0, coalesce((p_existing->>'gst')::numeric, 0) - coalesce((p_old->>'gst')::numeric, 0) + coalesce((p_new->>'gst')::numeric, 0)),
    'normalTotal', greatest(0, coalesce((p_existing->>'normalTotal')::numeric, coalesce((p_existing->>'total')::numeric, 0)) - coalesce((p_old->>'normalTotal')::numeric, coalesce((p_old->>'total')::numeric, 0)) + coalesce((p_new->>'normalTotal')::numeric, coalesce((p_new->>'total')::numeric, 0))),
    'total', greatest(0, coalesce((p_existing->>'total')::numeric, 0) - coalesce((p_old->>'total')::numeric, 0) + coalesce((p_new->>'total')::numeric, 0))
  );
$function$;

commit;
