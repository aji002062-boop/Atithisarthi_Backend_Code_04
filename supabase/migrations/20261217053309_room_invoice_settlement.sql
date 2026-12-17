-- Run as one transaction. Preserve function ownership, ACLs, RLS, idempotency
-- and existing issued documents. Abort on unrecognised function bodies.
set local lock_timeout='4s';
set local statement_timeout='35s';
alter table public.room_checkout_bill_formats drop constraint room_checkout_bill_formats_paper_width_check,
  add constraint room_checkout_bill_formats_paper_width_check check(paper_width in ('58','80','A4'));
-- Allocate on INSERT only, inside the settlement transaction and under the
-- caller's tenant RLS. A failed settlement consumes no number. Immutable
-- snapshots are the sequence ledger and reprints never enter this trigger.
create unique index room_tax_invoice_series on public.room_checkout_bill_snapshots
  (property_id,invoice_number) where snapshot_json->>'documentType'='tax_invoice';
create function public.issue_room_invoice_number() returns trigger
language plpgsql security invoker set search_path=pg_catalog as $fn$
declare
  fy integer;
  prefix text;
  serial bigint;
begin
  if new.property_id is null or new.tenant_id is null or new.issued_at is null
     or new.checkout_receipt_id is null or new.snapshot_json->>'provisional' is distinct from 'false'
     or new.snapshot_json#>>'{hotel,invoiceType}' is distinct from 'tax_invoice'
     or nullif(btrim(new.snapshot_json#>>'{hotel,gstin}'),'') is null then
    raise exception 'ROOM_TAX_INVOICE_INCOMPLETE';
  end if;
  fy := extract(year from (new.issued_at at time zone 'Asia/Kolkata') - interval '3 months');
  prefix := right(fy::text,2) || right((fy+1)::text,2) || '/' || new.property_id || '/';
  perform pg_advisory_xact_lock(hashtextextended('room-invoice/' || prefix,0));
  select coalesce(max(substring(invoice_number from length(prefix)+1)::bigint),0)+1 into serial
    from public.room_checkout_bill_snapshots
    where tenant_id=new.tenant_id and property_id=new.property_id and hotel_slug=new.hotel_slug
      and snapshot_json->>'documentType'='tax_invoice' and invoice_number like prefix||'%';
  if length(prefix)+length(serial::text)>16 then raise exception 'ROOM_TAX_INVOICE_SERIES_FULL'; end if;
  new.invoice_number := prefix || lpad(serial::text,least(16-length(prefix),greatest(6,length(serial::text))),'0');
  return new;
end
$fn$;
revoke all on function public.issue_room_invoice_number() from public, anon, authenticated;
create trigger zz_issue_room_invoice_number before insert on public.room_checkout_bill_snapshots
  for each row when (new.snapshot_json->>'documentType'='tax_invoice')
  execute function public.issue_room_invoice_number();

do $upgrade$
declare
  f regprocedure := 'public.settle_room_combined_checkout(text,bigint,numeric,text,text,text,text,text,text,text)'::regprocedure;
  src text := replace(pg_get_functiondef(f),chr(13),'');
  prev text;
begin
  if not exists(select from pg_proc where oid=f and proowner=current_user::regrole) then
    raise exception 'Unexpected function owner %',f;
  end if;
  prev:=src;
  src:=replace(src,$old$v_room_due,
      trim(p_payment_method)$old$,$new$v_room_due,
      'checkout_payment', trim(p_payment_method)$new$);
  if src=prev or length(src)-length(prev)<>20 then raise exception 'Unexpected code in %',f; end if;
  prev:=src;
  src:=replace(src,$old$amount,
      payment_method,$old$,$new$amount, payment_type,
      payment_method,$new$);
  if src=prev or length(src)-length(prev)<>14 then raise exception 'Unexpected code in %',f; end if;
  prev:=src;
  src:=replace(src,$old$    advance_paid = total_amount,
    balance_amount = 0,$old$,$new$    balance_amount = 0,$new$);
  if src=prev or length(src)-length(prev)<>-33 then raise exception 'Unexpected code in %',f; end if;
  execute src;
end
$upgrade$;

do $access$
begin
  if current_user <> 'postgres' or not exists (
    select from pg_roles where rolname='app_tenant_rpc_owner'
      and not (rolcanlogin or rolsuper or rolbypassrls or rolcreaterole or rolcreatedb)
  ) or exists (
    select from pg_auth_members where roleid='app_tenant_rpc_owner'::regrole
      and (inherit_option or set_option or grantor=current_user::regrole)
  ) or has_schema_privilege('app_tenant_rpc_owner','public','CREATE') then
    raise exception 'Unexpected tenant RPC role or operator';
  end if;
  grant app_tenant_rpc_owner to postgres with admin false, inherit false, set true granted by postgres;
end
$access$;
grant create on schema public to app_tenant_rpc_owner;
set local role app_tenant_rpc_owner;
do $upgrade$
declare
  f regprocedure := 'public.task6_finalize_room_checkout(text,bigint,numeric,text,text,text,text,text,text,text,text,jsonb,text)'::regprocedure;
  src text := replace(pg_get_functiondef(f),chr(13),'');
  prev text;
begin
  if not exists(select from pg_proc where oid=f and proowner=current_user::regrole) then
    raise exception 'Unexpected function owner %',f;
  end if;
  prev:=src;
  src:=replace(src,$old$booking_id, amount,
      payment_method$old$,$new$booking_id, amount, payment_type,
      payment_method$new$);
  if src=prev or length(src)-length(prev)<>14 then raise exception 'Unexpected code in %',f; end if;
  prev:=src;
  src:=replace(src,$old$v_room_due,
      btrim(p_payment_method)$old$,$new$v_room_due,
      'checkout_payment', btrim(p_payment_method)$new$);
  if src=prev or length(src)-length(prev)<>20 then raise exception 'Unexpected code in %',f; end if;
  prev:=src;
  src:=replace(src,$old$set advance_paid = total_amount,
      balance_amount$old$,$new$set balance_amount$new$);
  if src=prev or length(src)-length(prev)<>-35 then raise exception 'Unexpected code in %',f; end if;
  prev:=src;
  src:=replace(src,$old$p_snapshot_json->>'documentType', '') <> 'guest_folio'$old$,$new$p_snapshot_json->>'documentType', '') not in ('guest_folio','tax_invoice')$new$);
  if src=prev or length(src)-length(prev)<>20 then raise exception 'Unexpected code in %',f; end if;
  prev:=src;
  src:=replace(src,$old$if v_snapshot_grand_total is null$old$,$new$if coalesce((p_snapshot_json->>'snapshotVersion')::integer,0) >= 3 and (
       public.task6_safe_numeric(p_snapshot_json#>>'{totals,advancePaid}') is distinct from round(v_booking.total_amount-v_room_due,2)
       or public.task6_safe_numeric(p_snapshot_json#>>'{totals,checkoutPaid}') is distinct from v_final_due
     ) then raise exception using errcode='22023', message='TASK6_CHECKOUT_SNAPSHOT_TOTAL_MISMATCH'; end if;
  if v_snapshot_grand_total is null$new$);
  if src=prev or length(src)-length(prev)<>427 then raise exception 'Unexpected code in %',f; end if;
  execute src;
end
$upgrade$;

do $upgrade$
declare
  f regprocedure := 'public.record_room_booking_refund(text,bigint,numeric,text,text,text,text,text)'::regprocedure;
  src text := replace(pg_get_functiondef(f),chr(13),'');
  prev text;
begin
  if not exists(select from pg_proc where oid=f and proowner=current_user::regrole) then
    raise exception 'Unexpected function owner %',f;
  end if;
  prev:=src;
  src:=replace(src,$old$v_next_paid numeric(14,2);$old$,$new$v_next_paid numeric(14,2); v_net numeric(14,2);$new$);
  if src=prev or length(src)-length(prev)<>21 then raise exception 'Unexpected code in %',f; end if;
  prev:=src;
  src:=replace(src,$old$if p_amount<=0 or p_amount>greatest(0,v_booking.advance_paid)$old$,$new$v_net:=case when v_booking.booking_status='checked_out' then v_booking.total_amount-v_booking.balance_amount else v_booking.advance_paid end;
  if p_amount<=0 or p_amount>greatest(0,v_net)$new$);
  if src=prev or length(src)-length(prev)<>127 then raise exception 'Unexpected code in %',f; end if;
  prev:=src;
  src:=replace(src,$old$greatest(0,v_booking.advance_paid-p_amount)$old$,$new$greatest(0,v_net-p_amount)$new$);
  if src=prev or length(src)-length(prev)<>-17 then raise exception 'Unexpected code in %',f; end if;
  prev:=src;
  src:=replace(src,$old$set advance_paid=v_next_paid,$old$,$new$set advance_paid=least(advance_paid,v_next_paid),$new$);
  if src=prev or length(src)-length(prev)<>20 then raise exception 'Unexpected code in %',f; end if;
  prev:=src;
  src:=replace(src,$old$'advancePaid',v_next_paid,$old$,$new$'advancePaid',least(v_booking.advance_paid,v_next_paid),$new$);
  if src=prev or length(src)-length(prev)<>30 then raise exception 'Unexpected code in %',f; end if;
  execute src;
end
$upgrade$;

reset role;
revoke create on schema public from app_tenant_rpc_owner;
revoke app_tenant_rpc_owner from postgres granted by postgres restrict;
