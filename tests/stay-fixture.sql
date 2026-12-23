-- Only loaded by stay-folios.test.js into a disposable database.
create table hotels(id bigint,tenant_id uuid,slug text);
create table orders(tenant_id uuid,property_id bigint,hotel_slug text,room_booking_id bigint,items jsonb,totals jsonb,
  status text,payment_status text,room_service_charge_to_room boolean);
create table rooms(tenant_id uuid,property_id bigint,hotel_slug text,id bigint primary key,room_number text,
  room_type_id bigint,is_active boolean default true,status text default 'available',capacity int default 4,
  max_adults int default 3,max_children int default 2,base_price numeric default 1000,discount_price numeric,base_occupancy int,tax_percent numeric);
create table room_bookings(tenant_id uuid,property_id bigint,hotel_slug text,id bigint generated always as identity primary key,
  room_id bigint,guest_name text,guest_phone text,guest_email text,guest_id_proof text,check_in_date date,
  check_out_date date,adults int,children int,total_nights int,room_price numeric,tax_amount numeric,
  discount_amount numeric,total_amount numeric,advance_paid numeric,balance_amount numeric,booking_status text,
  payment_status text,booking_source text,created_by_user_id text,created_by_role text,notes text,
  rate_plan_id bigint,pricing_snapshot jsonb,idempotency_key text,tax_rule_id bigint,tax_snapshot jsonb,pricing_version int,
  guest_company_name text,guest_gstin text,guest_place_of_supply text,request_fingerprint text,updated_at timestamptz,
  checked_out_at timestamptz, unique(hotel_slug,idempotency_key));
create table room_maintenance(tenant_id uuid,property_id bigint,hotel_slug text,room_id bigint,status text,start_at timestamptz,end_at timestamptz);
create table hotel_room_tax_settings(tenant_id uuid,property_id bigint,hotel_slug text,is_configured boolean,gst_enabled boolean);
create table hotel_room_advance_policies(tenant_id uuid,property_id bigint,hotel_slug text,advance_mode text,allow_zero_advance boolean,allowed_payment_methods text[],allow_multiple_payments boolean,currency text default 'INR');
create table room_types(tenant_id uuid,property_id bigint,hotel_slug text,id bigint);
create table room_tax_rules(tenant_id uuid,property_id bigint,hotel_slug text,status text,effective_from date,effective_to date,version int);
create table room_rate_plans(tenant_id uuid,property_id bigint,hotel_slug text,id bigint,priority int,minimum_stay int,
  start_date date,end_date date,is_active boolean,nightly_price numeric,room_id bigint);
create table room_booking_payments(id bigint generated always as identity,hotel_slug text,booking_id bigint,amount numeric,
  payment_method text,payment_status text,transaction_id text,notes text,paid_at timestamptz,idempotency_key text,payment_type text,
  payment_group_id text,receipt_reference text,currency text,received_by text,received_role text,provider_reference text,updated_at timestamptz);
create unique index uq_room_booking_payment_provider_reference on room_booking_payments(hotel_slug,payment_method,provider_reference)
  where provider_reference is not null and length(trim(provider_reference))>0;
create unique index uq_room_booking_payment_receipt_scope on room_booking_payments(hotel_slug,receipt_reference)
  where receipt_reference is not null;
create unique index uq_room_booking_payments_scope_idempotency on room_booking_payments(hotel_slug,idempotency_key)
  where idempotency_key is not null;
create table room_booking_refunds(booking_id bigint,hotel_slug text,amount numeric,status text);
create table room_operation_audit(hotel_slug text,actor_id text,actor_role text,action text,target_type text,target_id text,new_value jsonb);
grant select,update,insert on all tables in schema public to app_tenant_runtime;
