-- TASK 8 / ONBOARDING-CREATE-DIAGNOSTIC-17. Confirm isolated staging bshkrtyrykaxaypzntzv.
-- Catalog and aggregate comparisons only. Sequence and row values stay inside the query.
begin isolation level repeatable read read only;
set local lock_timeout = '2s';
set local statement_timeout = '15s';
set local search_path = pg_catalog, public;

do $task8_create_diagnostic$
declare
  expected_operator constant name := 'postgres';
  relation regclass;
  sequence_id regclass;
  id_number smallint;
  id_identity text;
  default_fingerprint text;
  step_size bigint;
  cache_size bigint;
  cycles boolean;
  stored_value numeric;
  called boolean;
  greatest_id numeric;
  candidate numeric;
  occupied boolean;
  at_or_below_max boolean;
  profile_status text;
  sequences jsonb := '[]';
  unique_indexes jsonb;
begin
  if current_user <> expected_operator or session_user <> expected_operator or current_database() <> 'postgres'
     or current_setting('transaction_read_only') <> 'on'
     or not exists (select from pg_roles where rolname = expected_operator and rolcanlogin and rolbypassrls and not rolsuper) then
    raise exception 'TASK8_CREATE_DIAGNOSTIC_OPERATOR_MISMATCH';
  end if;

  foreach relation in array array['public.hotels'::regclass, 'saas_control.audit_events'::regclass,
                                 'public.hotel_ordering_settings'::regclass, 'public.hotel_ordering_settings_audit'::regclass] loop
    sequence_id := null;
    stored_value := null;
    called := null;
    greatest_id := null;
    candidate := null;
    occupied := null;
    at_or_below_max := null;
    step_size := null;
    cache_size := null;
    cycles := null;
    id_number := null;
    id_identity := null;
    default_fingerprint := null;
    select a.attnum, a.attidentity::text, md5(pg_get_expr(d.adbin, d.adrelid))
      into id_number, id_identity, default_fingerprint
    from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
    where a.attrelid = relation and a.attname = 'id' and not a.attisdropped
      and a.atttypid in ('smallint'::regtype, 'integer'::regtype, 'bigint'::regtype);
    profile_status := 'NO_NUMERIC_ID_COLUMN';
    if id_number is not null then
      sequence_id := pg_get_serial_sequence(relation::text, 'id')::regclass;
      profile_status := 'NO_OWNED_ID_SEQUENCE';
      if sequence_id is not null then
        select seqincrement, seqcache, seqcycle into step_size, cache_size, cycles from pg_sequence where seqrelid = sequence_id;
        if not has_sequence_privilege(current_user, sequence_id, 'SELECT') then
          profile_status := 'SEQUENCE_READ_UNAVAILABLE';
        elsif not has_column_privilege(current_user, relation, id_number, 'SELECT') or row_security_active(relation) then
          profile_status := 'UNFILTERED_ID_READ_UNAVAILABLE';
        elsif cache_size <> 1 or cycles or step_size <= 0 then
          profile_status := 'UNSUPPORTED_SEQUENCE_OPTIONS';
        else
          execute format('select last_value::numeric, is_called from %s', sequence_id) into stored_value, called;
          execute format('select max(id)::numeric from %s', relation) into greatest_id;
          candidate := case when called then stored_value + step_size else stored_value end;
          execute format('select exists(select from %s where id::numeric = $1)', relation) into occupied using candidate;
          at_or_below_max := case when greatest_id is null then false else candidate <= greatest_id end;
          profile_status := 'READ_ONLY_SEQUENCE_SNAPSHOT';
        end if;
      end if;
    end if;
    sequences := sequences || jsonb_build_array(jsonb_build_object(
      'relation', relation::text, 'idIdentity', id_identity, 'idDefaultFingerprint', default_fingerprint,
      'sequence', sequence_id::text, 'status', profile_status, 'increment', step_size, 'cacheSize', cache_size,
      'cycles', cycles, 'isCalled', called, 'storedCandidateOccupied', occupied, 'storedCandidateAtOrBelowMaxId', at_or_below_max));
  end loop;

  select coalesce(jsonb_agg(jsonb_build_object(
    'relation', i.indrelid::regclass::text, 'index', i.indexrelid::regclass::text,
    'primary', i.indisprimary, 'valid', i.indisvalid, 'ready', i.indisready,
    'columns', (select jsonb_agg(a.attname order by k.position)
      from unnest(i.indkey::smallint[]) with ordinality k(number, position)
      left join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.number
      where k.position <= i.indnkeyatts),
    'predicatePresent', i.indpred is not null, 'expressionPresent', i.indexprs is not null,
    'fingerprint', md5(pg_get_indexdef(i.indexrelid))) order by i.indrelid, i.indexrelid), '[]'::jsonb)
    into unique_indexes
  from pg_index i where i.indisunique and i.indrelid in (
    'public.tenants'::regclass, 'public.hotels'::regclass, 'saas_control.tenant_lifecycle'::regclass,
    'saas_control.audit_events'::regclass, 'saas_control.idempotency'::regclass);

  perform set_config('saas.task8_create_diagnostic', jsonb_build_object(
    'check', 'TASK8_ONBOARDING_CREATE_DIAGNOSTIC_V1', 'capturedAt', current_timestamp,
    'transactionReadOnly', current_setting('transaction_read_only'), 'sequences', sequences, 'uniqueIndexes', unique_indexes,
    'runtimeConfig', (select jsonb_build_object('rows', count(*), 'enabled', bool_or(enabled),
      'productionActivation', bool_or(production_activation), 'providerMode', max(provider_mode)) from saas_control.runtime_config),
    'adminGrants', (select count(*) from saas_control.admin_grants),
    'managedTenants', (select count(*) from saas_control.tenant_lifecycle),
    'scope', 'CATALOG_AND_AGGREGATE_COMPARISONS_ONLY')::text, true);
end
$task8_create_diagnostic$;

select current_setting('saas.task8_create_diagnostic')::jsonb as task8_result;
commit;
