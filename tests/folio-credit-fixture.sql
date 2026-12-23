alter table hotel_room_tax_settings add column gst_registered boolean,add column state_code text,add column gstin text,add column legal_business_name text;
update hotel_room_tax_settings set gst_registered=true,gst_enabled=true,state_code='27',gstin='27ABCDE1234F1Z5',legal_business_name='QA Test';
create table hotel_profiles(tenant_id uuid,property_id bigint,hotel_slug text,hotel_name text,location jsonb);
insert into hotel_profiles select tenant_id,id,slug,'QA Test','{"address":"Test road"}' from hotels;
create table room_checkout_bill_formats(tenant_id uuid,property_id bigint,hotel_slug text,is_active boolean);
alter table rooms add column title text,add column floor text;
alter table orders add column id bigint,add column payment_method text, add column billing_status text, add column created_at timestamptz,
 add column room_id bigint,add column room_number text,add column room_service_guest_name text;
alter table room_booking_payments add column created_at timestamptz default now();
alter table room_booking_refunds add column id bigint,add column transaction_id text,add column payment_method text,
 add column reason text,add column created_at timestamptz,add column tax_adjustment_snapshot jsonb;
create table room_checkout_receipts(id bigint generated always as identity,tenant_id uuid,property_id bigint,hotel_slug text,booking_id bigint unique,idempotency_key text,request_fingerprint text,amount numeric,room_amount numeric,food_amount numeric,currency text,payment_method text,payment_status text,notes text,created_by_user_id text,created_by_role text,paid_at timestamptz,updated_at timestamptz,created_at timestamptz default now());
create table room_checkout_bill_snapshots(id bigint generated always as identity,tenant_id uuid,property_id bigint,hotel_slug text,booking_id bigint unique,checkout_receipt_id bigint,folio_number text,invoice_number text,snapshot_version int,template_version int,snapshot_json jsonb,payload_hash text,issued_by text,issued_by_role text,issued_at timestamptz);
create table room_checkout_bill_audit(tenant_id uuid,property_id bigint,hotel_slug text,booking_id bigint,snapshot_id bigint,actor_id text,actor_role text,action text,format_version int,details_json jsonb);
grant select,insert on hotel_profiles,room_checkout_bill_formats,room_checkout_receipts,room_checkout_bill_snapshots,room_checkout_bill_audit to app_tenant_runtime;
