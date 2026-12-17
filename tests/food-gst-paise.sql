-- Run after the paise migration in a disposable PostgreSQL database.
do $test$
declare
  items jsonb := '[{"qty":2,"price":3,"lineTotal":6}]';
  old_total jsonb := '{"subtotal":6,"gst":0,"gstPercent":5,"total":6,"normalTotal":6,"deliveryCharge":0}';
  amount jsonb := '{"subtotal":6,"gst":0.30,"gstPercent":5,"total":6.30,"normalTotal":6.30,"deliveryCharge":0,"gstPrecision":2}';
  half jsonb := '{"subtotal":0.10,"gst":0.01,"gstPercent":5,"total":0.11,"normalTotal":0.11,"deliveryCharge":0,"gstPrecision":2}';
  combined_order jsonb;
begin
  if not public.task6_order_snapshot_valid(items,old_total)
     or not public.task6_order_snapshot_valid(items,amount)
     or public.task6_order_snapshot_valid(items,old_total || '{"gstPrecision":2}')
     or public.task6_order_snapshot_valid(items,amount - 'gstPrecision')
     or public.task6_order_snapshot_valid(items,amount || '{"gstPrecision":3}')
     or public.task6_order_snapshot_valid(items,amount || '{"gst":0.301}')
     or public.task6_order_snapshot_valid(items,amount || '{"total":6}') then
    raise exception 'Food GST version, precision or balance check failed';
  end if;
  combined_order:=public.merge_qr_order_totals(half,half);
  if not public.task6_order_snapshot_valid('[{"qty":2,"price":0.10,"lineTotal":0.20}]',combined_order)
    or (combined_order->>'total')::numeric <> 0.21
    or public.replace_qr_order_totals(combined_order,half,'{}') <> half then
    raise exception 'GST drift after table additions or corrections';
  end if;
end
$test$;
