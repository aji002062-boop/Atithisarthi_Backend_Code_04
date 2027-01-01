-- Preserve the installed finalizer's tenant locks, replay handling, line checks and ACL.
-- No order, snapshot or payment is rewritten. Restore the preceding definition
-- from scripts/task6-e-a-pos-billing-finalizer.sql to roll back before new issues.
set local lock_timeout = '3s';
do $migration$
declare
  target regprocedure := 'public.task6_finalize_order_family(text,bigint,text,text,text,timestamptz,text,text,jsonb)'::regprocedure;
  definition text := replace(pg_get_functiondef(target),chr(13),'');
  routine_owner name;
  switched boolean := false;
  old_guard text := $old$       or not public.task6_order_snapshot_valid(to_jsonb(v_order.items), to_jsonb(v_order.totals)) then$old$;
  old_total text := $old$    v_payable := public.task6_order_payable_total(
      to_jsonb(v_order.items), to_jsonb(v_order.totals)
    );$old$;
  adjusted_guard text := $new$       or (not coalesce(to_jsonb(v_order.totals) ? 'approvalId',false)
           and not public.task6_order_snapshot_valid(to_jsonb(v_order.items), to_jsonb(v_order.totals))) then$new$;
  adjusted_total text := $new$    if to_jsonb(v_order.totals) ? 'approvalId' then
      -- An adjustment must be tied to this exact order. Check it under the
      -- caller's normal RLS scope, inside the existing family row locks.
      declare
        t jsonb := to_jsonb(v_order.totals);
        approved jsonb;
        base numeric := public.task6_safe_numeric(t->>'subtotal');
        discount numeric := public.task6_safe_numeric(t->>'discount');
        rate numeric := public.task6_safe_numeric(t->>'gstPercent');
        places integer := case when t ? 'gstPrecision' then 2 else 0 end;
        full_tax numeric := round(base * rate / 100, places);
        net_tax numeric := round((base - discount) * rate / 100, places);
        printed jsonb := v_snapshot_json->'totals';
      begin
        select a.details->'totals' into approved
        from public.staff_approvals a
        where a.tenant_id = v_order.tenant_id and a.property_id = v_order.property_id
          and a.hotel_slug = v_order.hotel_slug and a.order_id = v_order.id
          and a.id = case when (t->>'approvalId') ~ '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
                       then (t->>'approvalId')::uuid end and a.decision = 'approved'
          and ((a.kind = 'discount' and public.task6_safe_numeric(a.details->>'amount') = discount * 100
                and discount < public.task6_safe_numeric(a.details->'totals'->>'subtotal'))
            or (a.kind = 'complimentary' and discount = public.task6_safe_numeric(a.details->'totals'->>'subtotal')));

        -- Reuse the standard item, gross subtotal and original tax validation.
        -- Subsequent rounds can add to the subtotal, never to the approved discount.
        v_payable := base - discount + net_tax;
        if not found or (v_order.order_source = 'staff' and v_order.payment_gateway is null
          and v_order.gateway_order_id is null and v_order.gateway_payment_id is null
          and v_order.room_booking_id is null and not coalesce(v_order.room_service_charge_to_room, false)
          and (t - array['approvalId','subtotal','gst','gstPercent','gstPrecision','discount',
                         'total','normalTotal','deliveryCharge','additionRounds']) = '{}'::jsonb
          and discount > 0 and discount = round(discount, 2) and discount <= base
          and base = round(base, 2) and t->'deliveryCharge' = '0'::jsonb
          and (t - array['approvalId','subtotal','gst','total','normalTotal','additionRounds'])
            = (approved - array['subtotal','gst','total','normalTotal','additionRounds'])
          and (t - 'approvalId' = approved or
            (public.task6_safe_numeric(t->>'additionRounds') > coalesce(public.task6_safe_numeric(approved->>'additionRounds'),1)
             and base >= public.task6_safe_numeric(approved->>'subtotal')))
          and public.task6_order_snapshot_valid(to_jsonb(v_order.items),
            (t - 'approvalId' - 'discount') || jsonb_build_object('gst',full_tax,
              'normalTotal',base + full_tax,'total',base + full_tax))
          and t->'gst' = to_jsonb(net_tax)
          and t->'normalTotal' = to_jsonb(v_payable) and t->'total' = to_jsonb(v_payable)
          and printed->'discount' = to_jsonb(discount) and printed->'itemSubtotal' = to_jsonb(base)
          and printed->'grandTotal' = to_jsonb(v_payable)
          and jsonb_array_length(printed->'taxes') = 1 and printed->'taxes'->0->'amount' = to_jsonb(net_tax)
        ) is not true then
          raise exception using errcode = '23514', message = 'TASK6_ORDER_BILL_APPROVAL_MISMATCH';
        end if;
      end;
    else
      v_payable := public.task6_order_payable_total(
        to_jsonb(v_order.items), to_jsonb(v_order.totals)
      );
    end if;$new$;
begin
  select proowner::regrole::text into routine_owner from pg_proc where oid=target and not prosecdef;
  if routine_owner is null or strpos(definition, old_guard)=0 or strpos(definition, old_total)=0
     or strpos(definition, 'TASK6_ORDER_BILL_APPROVAL_MISMATCH')<>0 then
    raise exception 'Unexpected billing function definition';
  end if;
  if routine_owner <> current_user then
    if current_user <> 'postgres' or routine_owner <> 'app_tenant_rpc_owner'
       or has_schema_privilege(routine_owner,'public','CREATE')
       or not exists (select from pg_roles where rolname=routine_owner
         and not (rolcanlogin or rolsuper or rolbypassrls or rolcreaterole or rolcreatedb))
       or exists (select from pg_auth_members where roleid=routine_owner::regrole
         and member=current_user::regrole and (inherit_option or set_option or grantor=current_user::regrole))
    then raise exception 'Unexpected billing operator'; end if;
    -- Only for CREATE OR REPLACE in this atomic block. The RPC stays SECURITY INVOKER.
    switched := true;
    grant app_tenant_rpc_owner to postgres with admin false, inherit false, set true granted by postgres;
    grant create on schema public to app_tenant_rpc_owner;
    set local role app_tenant_rpc_owner;
  end if;
  execute replace(replace(definition,old_guard,adjusted_guard),old_total,adjusted_total);
  if switched then
    reset role;
    revoke create on schema public from app_tenant_rpc_owner;
    revoke app_tenant_rpc_owner from postgres granted by postgres restrict;
  end if;
end;
$migration$;
