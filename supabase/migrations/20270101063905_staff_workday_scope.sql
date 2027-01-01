-- Evaluate transaction-local property settings once per statement.
set local lock_timeout='3s';
alter policy property_scope on public.staff_day_log
  using (tenant_id=(select nullif(current_setting('app.tenant_id',true),'')::uuid)
    and property_id=(select nullif(current_setting('app.property_id',true),'')::bigint))
  with check (tenant_id=(select nullif(current_setting('app.tenant_id',true),'')::uuid)
    and property_id=(select nullif(current_setting('app.property_id',true),'')::bigint));
alter policy property_scope on public.staff_approvals
  using (tenant_id=(select nullif(current_setting('app.tenant_id',true),'')::uuid)
    and property_id=(select nullif(current_setting('app.property_id',true),'')::bigint))
  with check (tenant_id=(select nullif(current_setting('app.tenant_id',true),'')::uuid)
    and property_id=(select nullif(current_setting('app.property_id',true),'')::bigint));
alter policy property_scope on public.staff_digest_schedule
  using (tenant_id=(select nullif(current_setting('app.tenant_id',true),'')::uuid)
    and property_id=(select nullif(current_setting('app.property_id',true),'')::bigint))
  with check (tenant_id=(select nullif(current_setting('app.tenant_id',true),'')::uuid)
    and property_id=(select nullif(current_setting('app.property_id',true),'')::bigint));
alter policy property_scope on public.staff_digest
  using (tenant_id=(select nullif(current_setting('app.tenant_id',true),'')::uuid)
    and property_id=(select nullif(current_setting('app.property_id',true),'')::bigint))
  with check (tenant_id=(select nullif(current_setting('app.tenant_id',true),'')::uuid)
    and property_id=(select nullif(current_setting('app.property_id',true),'')::bigint));
