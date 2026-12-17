begin;
-- Run as one transaction. Preserve function ownership, ACLs, RLS, idempotency
-- and existing issued documents. Abort on unrecognised function bodies.
set local lock_timeout='4s';
set local statement_timeout='35s';
-- Drain new checkout requests before recovery. Keep issued invoices and
-- their unique index, payment history and the corrected refund cap.
drop trigger zz_issue_room_invoice_number on public.room_checkout_bill_snapshots;
drop function public.issue_room_invoice_number();
alter table public.room_checkout_bill_formats drop constraint room_checkout_bill_formats_paper_width_check;
update public.room_checkout_bill_formats set paper_width='80' where paper_width='A4';
alter table public.room_checkout_bill_formats add constraint room_checkout_bill_formats_paper_width_check
  check(paper_width in ('58','80'));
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
  src:=replace(src,$old$    balance_amount = 0,$old$,$new$    advance_paid = total_amount,
    balance_amount = 0,$new$);
  if src=prev or length(src)-length(prev)<>33 then raise exception 'Unexpected code in %',f; end if;
  prev:=src;
  src:=replace(src,$old$amount, payment_type,
      payment_method,$old$,$new$amount,
      payment_method,$new$);
  if src=prev or length(src)-length(prev)<>-14 then raise exception 'Unexpected code in %',f; end if;
  prev:=src;
  src:=replace(src,$old$v_room_due,
      'checkout_payment', trim(p_payment_method)$old$,$new$v_room_due,
      trim(p_payment_method)$new$);
  if src=prev or length(src)-length(prev)<>-20 then raise exception 'Unexpected code in %',f; end if;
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
  src:=replace(src,$old$if coalesce((p_snapshot_json->>'snapshotVersion')::integer,0) >= 3 and (
       public.task6_safe_numeric(p_snapshot_json#>>'{totals,advancePaid}') is distinct from round(v_booking.total_amount-v_room_due,2)
       or public.task6_safe_numeric(p_snapshot_json#>>'{totals,checkoutPaid}') is distinct from v_final_due
     ) then raise exception using errcode='22023', message='TASK6_CHECKOUT_SNAPSHOT_TOTAL_MISMATCH'; end if;
  if v_snapshot_grand_total is null$old$,$new$if v_snapshot_grand_total is null$new$);
  if src=prev or length(src)-length(prev)<>-427 then raise exception 'Unexpected code in %',f; end if;
  prev:=src;
  src:=replace(src,$old$p_snapshot_json->>'documentType', '') not in ('guest_folio','tax_invoice')$old$,$new$p_snapshot_json->>'documentType', '') <> 'guest_folio'$new$);
  if src=prev or length(src)-length(prev)<>-20 then raise exception 'Unexpected code in %',f; end if;
  prev:=src;
  src:=replace(src,$old$set balance_amount$old$,$new$set advance_paid = total_amount,
      balance_amount$new$);
  if src=prev or length(src)-length(prev)<>35 then raise exception 'Unexpected code in %',f; end if;
  prev:=src;
  src:=replace(src,$old$v_room_due,
      'checkout_payment', btrim(p_payment_method)$old$,$new$v_room_due,
      btrim(p_payment_method)$new$);
  if src=prev or length(src)-length(prev)<>-20 then raise exception 'Unexpected code in %',f; end if;
  prev:=src;
  src:=replace(src,$old$booking_id, amount, payment_type,
      payment_method$old$,$new$booking_id, amount,
      payment_method$new$);
  if src=prev or length(src)-length(prev)<>-14 then raise exception 'Unexpected code in %',f; end if;
  execute src;
end
$upgrade$;


reset role;
revoke create on schema public from app_tenant_rpc_owner;
revoke app_tenant_rpc_owner from postgres granted by postgres restrict;
commit;
