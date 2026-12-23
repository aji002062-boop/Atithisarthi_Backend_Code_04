-- Evaluate the immutable per-transaction scope once per statement.
alter policy property_scope on public.property_operations
  using (tenant_id=(select nullif(current_setting('app.tenant_id',true),'')::uuid)
     and property_id=(select nullif(current_setting('app.property_id',true),'')::bigint))
  with check (tenant_id=(select nullif(current_setting('app.tenant_id',true),'')::uuid)
     and property_id=(select nullif(current_setting('app.property_id',true),'')::bigint));
