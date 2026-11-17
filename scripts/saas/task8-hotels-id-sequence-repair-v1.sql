-- TASK 8 / HOTELS-ID-SEQUENCE-REPAIR-18. Confirm isolated TEST bshkrtyrykaxaypzntzv.
-- Run the entire file in a quiet staging window. No session UUID is needed.
-- The only durable change is a forward-only restart of public.hotels_id_seq if behind.
begin isolation level read committed;
set local lock_timeout = '2s';
set local statement_timeout = '15s';
set local search_path = pg_catalog, public;
set local row_security = on;

do $task8_hotels_sequence_repair$
declare
  expected_operator constant name := 'postgres';
  operator_id oid := to_regrole(expected_operator);
  hotel_id oid := 'public.hotels'::regclass;
  sequence_id oid := 'public.hotels_id_seq'::regclass;
  id_number smallint;
  before_state jsonb;
  state jsonb;
  stored_value numeric;
  stored_called boolean;
  old_candidate numeric;
  maximum_id numeric;
  restart_at numeric;
  current_value numeric;
  current_called boolean;
  current_candidate numeric;
  advanced boolean := false;
  pass integer;
begin
  if current_user <> expected_operator or session_user <> expected_operator or current_database() <> 'postgres'
     or current_setting('server_version_num')::integer / 10000 <> 17
     or current_setting('transaction_isolation') <> 'read committed'
     or current_setting('session_replication_role') <> 'origin'
     or not exists (select from pg_roles where oid = operator_id and rolcanlogin and rolbypassrls and not rolsuper)
     or not exists (select from pg_class where oid = hotel_id and relowner = operator_id and relkind = 'r'
                    and relpersistence = 'p' and relrowsecurity and relforcerowsecurity)
     or not exists (select from pg_class where oid = sequence_id and relowner = operator_id
                    and relkind = 'S' and relpersistence = 'p') then
    raise exception 'TASK8_HOTELS_SEQUENCE_AUTHORITY_MISMATCH';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('task8-hotels-id-sequence-repair-v1', 0));
  -- Lock table writers first. READ COMMITTED sees writers that completed before this lock.
  lock table only public.hotels in share row exclusive mode;
  -- A same-owner ALTER acquires the sequence DDL lock without changing parameters.
  -- Hold this lock before inspecting state so a standalone allocation cannot race the read.
  alter sequence public.hotels_id_seq owner to current_user;

  select attnum into id_number from pg_attribute where attrelid = hotel_id and attname = 'id'
    and atttypid = 'bigint'::regtype and attnotnull and attidentity = '' and attgenerated = '' and not attisdropped;
  if id_number is null
     or exists (select from pg_inherits where inhparent = hotel_id or inhrelid = hotel_id)
     or pg_get_serial_sequence('public.hotels', 'id')::regclass is distinct from sequence_id::regclass
     or not exists (select from pg_depend where classid = 'pg_class'::regclass and objid = sequence_id
                    and objsubid = 0 and refclassid = 'pg_class'::regclass and refobjid = hotel_id
                    and refobjsubid = id_number and deptype = 'a')
     or (select md5(pg_get_expr(adbin, adrelid)) from pg_attrdef
         where adrelid = hotel_id and adnum = id_number) is distinct from 'd3004cc9dbc09fac3a0e3044dbb44c28'
     or not exists (select from pg_sequence where seqrelid = sequence_id and seqtypid = 'bigint'::regtype
                    and seqincrement = 1 and seqcache = 1 and not seqcycle)
     or row_security_active(hotel_id) then
    raise exception 'TASK8_HOTELS_SEQUENCE_DEFINITION_MISMATCH';
  end if;

  if (select count(*) from pg_index where indrelid = hotel_id and indisunique) <> 3
     or exists (select from (values
          ('hotels_pkey', 'f7780ba22f94ef90aea0f42b7ca33856'),
          ('hotels_slug_key', 'ae6003fb719cd363550d7cc26dbdd461'),
          ('hotels_tenant_id_id_uidx', '1c9c4c1b7a4f6110b1c27ef6e35aee4b')
        ) expected(name, fingerprint)
        where not exists (select from pg_index i join pg_class c on c.oid = i.indexrelid
          where i.indrelid = hotel_id and c.relname = expected.name and i.indisunique
            and i.indisvalid and i.indisready and i.indpred is null and i.indexprs is null
            and md5(pg_get_indexdef(i.indexrelid)) = expected.fingerprint)) then
    raise exception 'TASK8_HOTELS_SEQUENCE_INDEX_PROFILE_MISMATCH';
  end if;

  for pass in 0..1 loop
    select jsonb_build_object(
      'table', (select jsonb_build_object('owner', relowner, 'kind', relkind, 'persistence', relpersistence,
        'rls', relrowsecurity, 'forceRls', relforcerowsecurity, 'acl', relacl::text, 'options', reloptions::text)
        from pg_class where oid = hotel_id),
      'sequence', (select jsonb_build_object('owner', c.relowner, 'kind', c.relkind, 'persistence', c.relpersistence,
        'acl', c.relacl::text, 'options', c.reloptions::text, 'definition', to_jsonb(s))
        from pg_class c join pg_sequence s on s.seqrelid = c.oid where c.oid = sequence_id),
      'sequenceDependencies', (select jsonb_agg(to_jsonb(d) order by d.classid,d.objid,d.objsubid,d.refclassid,d.refobjid,d.refobjsubid,d.deptype)
        from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = sequence_id),
      'columns', (select jsonb_agg(jsonb_build_object('number', a.attnum, 'name', a.attname, 'type', a.atttypid,
        'notNull', a.attnotnull, 'identity', a.attidentity, 'generated', a.attgenerated, 'acl', a.attacl::text,
        'default', md5(pg_get_expr(d.adbin,d.adrelid))) order by a.attnum)
        from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
        where a.attrelid = hotel_id and a.attnum > 0 and not a.attisdropped),
      'indexes', (select jsonb_agg(jsonb_build_object('catalog', to_jsonb(i), 'definition', md5(pg_get_indexdef(i.indexrelid))) order by i.indexrelid)
        from pg_index i where i.indrelid = hotel_id),
      'constraints', (select jsonb_agg(to_jsonb(c) order by c.oid) from pg_constraint c where c.conrelid = hotel_id),
      'triggers', (select jsonb_agg(to_jsonb(t) order by t.oid) from pg_trigger t where t.tgrelid = hotel_id),
      'policies', (select jsonb_agg(to_jsonb(p) order by p.oid) from pg_policy p where p.polrelid = hotel_id),
      'memberships', (select jsonb_agg(to_jsonb(m) order by m.roleid,m.member,m.grantor) from pg_auth_members m),
      'runtime', (select jsonb_build_object('rows', count(*), 'enabled', bool_or(enabled),
        'production', bool_or(production_activation), 'mode', max(provider_mode)) from saas_control.runtime_config),
      'grants', (select count(*) from saas_control.admin_grants),
      'managed', (select count(*) from saas_control.tenant_lifecycle),
      'plans', (select count(*) from saas_control.plan_versions),
      'contracts', (select count(*) from saas_control.contracts),
      'subscriptions', (select count(*) from saas_control.subscriptions),
      'invoices', (select count(*) from saas_control.invoices),
      'payments', (select count(*) from saas_control.payment_evidence)
    ) into state;

    if state->'runtime' is distinct from '{"rows":1,"enabled":false,"production":false,"mode":"mock_test"}'::jsonb
       or exists (select from jsonb_each(state) x where x.key in
          ('grants','managed','plans','contracts','subscriptions','invoices','payments') and x.value <> '0'::jsonb)
       or row_security_active('saas_control.runtime_config'::regclass)
       or row_security_active('saas_control.admin_grants'::regclass)
       or row_security_active('saas_control.tenant_lifecycle'::regclass) then
      raise exception 'TASK8_HOTELS_SEQUENCE_OFF_BASELINE_REQUIRED';
    end if;

    if pass = 0 then
      before_state := state;
      select last_value::numeric, is_called into stored_value, stored_called from public.hotels_id_seq;
      select max(id)::numeric into maximum_id from public.hotels;
      old_candidate := stored_value + case when stored_called then 1 else 0 end;
      restart_at := greatest(old_candidate, coalesce(maximum_id + 1, old_candidate));
      if old_candidate < (state#>>'{sequence,definition,seqmin}')::numeric
         or restart_at > (state#>>'{sequence,definition,seqmax}')::numeric then
        raise exception 'TASK8_HOTELS_SEQUENCE_RANGE_EXHAUSTED';
      end if;
      if restart_at > old_candidate then
        execute format('alter sequence public.hotels_id_seq restart with %s', restart_at::bigint);
        advanced := true;
      end if;
    else
      if state is distinct from before_state then
        raise exception 'TASK8_HOTELS_SEQUENCE_UNEXPECTED_METADATA_DELTA';
      end if;
      select last_value::numeric, is_called into current_value, current_called from public.hotels_id_seq;
      current_candidate := current_value + case when current_called then 1 else 0 end;
      if current_candidate <> restart_at or current_candidate < old_candidate
         or (maximum_id is not null and current_candidate <= maximum_id)
         or exists (select from public.hotels where id = current_candidate::bigint)
         or (advanced and (current_called or current_value <> restart_at))
         or (not advanced and (current_value <> stored_value or current_called is distinct from stored_called)) then
        raise exception 'TASK8_HOTELS_SEQUENCE_FORWARD_ONLY_CHECK_FAILED';
      end if;
    end if;
  end loop;
end
$task8_hotels_sequence_repair$;
commit;

-- Read the durable state after commit. The independent checkpoint-17 query is also required.
begin read only;
set local statement_timeout = '10s';
set local search_path = pg_catalog, public;
do $task8_hotels_sequence_receipt$
declare
  candidate numeric;
  maximum_id numeric;
begin
  if current_user <> 'postgres' or session_user <> 'postgres' or current_database() <> 'postgres'
     or not exists (select from pg_roles where rolname = current_user and rolcanlogin and rolbypassrls and not rolsuper) then
    raise exception 'TASK8_HOTELS_SEQUENCE_RECEIPT_OPERATOR_MISMATCH';
  end if;
  select last_value::numeric + case when is_called then 1 else 0 end into candidate from public.hotels_id_seq;
  select max(id)::numeric into maximum_id from public.hotels;
  perform set_config('saas.task8_hotels_sequence_receipt', jsonb_build_object(
    'check', 'TASK8_HOTELS_ID_SEQUENCE_REPAIR_V1', 'capturedAt', current_timestamp,
    'sequence', 'public.hotels_id_seq', 'candidateAboveMaxId', maximum_id is null or candidate > maximum_id,
    'candidateOccupied', exists (select from public.hotels where id::numeric = candidate),
    'runtimeConfig', (select jsonb_build_object('rows', count(*), 'enabled', bool_or(enabled),
      'productionActivation', bool_or(production_activation), 'providerMode', max(provider_mode)) from saas_control.runtime_config),
    'adminGrants', (select count(*) from saas_control.admin_grants),
    'managedTenants', (select count(*) from saas_control.tenant_lifecycle),
    'scope', 'FORWARD_ONLY_HOTELS_ID_SEQUENCE_REPAIR')::text, true);
end
$task8_hotels_sequence_receipt$;
select current_setting('saas.task8_hotels_sequence_receipt')::jsonb as task8_result;
commit;
