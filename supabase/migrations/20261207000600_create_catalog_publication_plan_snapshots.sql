begin;

create table catalog_import.publication_catalog_state (
    singleton boolean primary key default true check (singleton),
    source_version bigint not null default 0,
    publication_version bigint not null default 0
);

insert into catalog_import.publication_catalog_state (singleton) values (true);

create table catalog_import.publication_plans (
    plan_id uuid primary key default gen_random_uuid(),
    actor text not null,
    action text not null check (action in ('publish', 'unpublish')),
    target_database text not null,
    rules_version integer not null check (rules_version > 0),
    import_run_id uuid not null references catalog_import.import_runs (id),
    import_snapshot_sha256 text not null check (import_snapshot_sha256 ~ '^[0-9a-f]{64}$'),
    source_version bigint not null,
    publication_version bigint not null,
    expected_publication_version bigint not null,
    candidate_limit integer not null check (candidate_limit between 1 and 5000),
    candidate_count bigint not null default 0,
    excluded_count bigint not null default 0,
    exclusion_reasons jsonb not null default '{}'::jsonb,
    compensates_operation_id uuid,
    checksum text check (checksum ~ '^[0-9a-f]{64}$'),
    candidate_list_sha256 text check (candidate_list_sha256 ~ '^[0-9a-f]{64}$'),
    excluded_list_sha256 text check (excluded_list_sha256 ~ '^[0-9a-f]{64}$'),
    status text not null default 'building'
        check (status in ('building', 'ready', 'applying', 'applied', 'stale', 'expired')),
    next_batch integer not null default 0 check (next_batch >= 0),
    created_at timestamptz not null default clock_timestamp(),
    expires_at timestamptz not null
);

create table catalog_import.publication_plan_rows (
    plan_id uuid not null references catalog_import.publication_plans (plan_id) on delete cascade,
    ordinal bigint not null,
    candidate_ordinal bigint,
    building_id uuid not null,
    bin text,
    eligible boolean not null,
    exclusion_reasons text[] not null default '{}',
    expected_published_at timestamptz,
    primary key (plan_id, ordinal),
    unique (plan_id, building_id),
    check ((eligible and candidate_ordinal is not null and cardinality(exclusion_reasons) = 0)
        or (not eligible and candidate_ordinal is null and cardinality(exclusion_reasons) > 0))
);

create unique index publication_plan_candidates_idx
    on catalog_import.publication_plan_rows (plan_id, candidate_ordinal)
    where candidate_ordinal is not null;

alter table catalog_import.publication_catalog_state enable row level security;
alter table catalog_import.publication_plans enable row level security;
alter table catalog_import.publication_plan_rows enable row level security;

revoke all privileges on table
    catalog_import.publication_catalog_state,
    catalog_import.publication_plans,
    catalog_import.publication_plan_rows
from public, anon, authenticated, service_role, renttruth_catalog_publisher,
    renttruth_catalog_reader, renttruth_catalog_public_view_owner;

grant select, update on table catalog_import.publication_catalog_state
    to renttruth_catalog_publication_writer;
grant select, insert, update on table catalog_import.publication_plans
    to renttruth_catalog_publication_writer;
grant select, insert, update, delete on table catalog_import.publication_plan_rows
    to renttruth_catalog_publication_writer;
grant insert on table catalog_import.publication_events,
    catalog_import.publication_event_buildings
to renttruth_catalog_publication_writer;

create policy publication_state_writer_access
    on catalog_import.publication_catalog_state for all
    to renttruth_catalog_publication_writer using (true) with check (true);
create policy publication_plans_writer_access
    on catalog_import.publication_plans for all
    to renttruth_catalog_publication_writer using (true) with check (true);
create policy publication_plan_rows_writer_access
    on catalog_import.publication_plan_rows for all
    to renttruth_catalog_publication_writer using (true) with check (true);
create policy publication_events_writer_insert
    on catalog_import.publication_events for insert
    to renttruth_catalog_publication_writer with check (true);
create policy publication_event_buildings_writer_insert
    on catalog_import.publication_event_buildings for insert
    to renttruth_catalog_publication_writer with check (true);

-- ALTER FUNCTION ... OWNER TO requires the new owner to hold CREATE on the schema, and the schema
-- grant must therefore precede the first ownership change. It is revoked again near the end of this file.
grant create on schema catalog_import to renttruth_catalog_publication_writer;

create function catalog_import.bump_publication_source_version()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog
set row_security = on
as $function$
begin
    update catalog_import.publication_catalog_state
    set source_version = source_version + 1
    where singleton;
    return null;
end;
$function$;
alter function catalog_import.bump_publication_source_version()
    owner to renttruth_catalog_publication_writer;
revoke all privileges on function catalog_import.bump_publication_source_version()
    from public, anon, authenticated, service_role, renttruth_catalog_publisher;

create trigger publication_source_version_buildings_insert_delete
    after insert or delete or truncate on public.buildings
    for each statement execute function catalog_import.bump_publication_source_version();
create trigger publication_source_version_buildings_update
    after update of id, latitude, longitude, source_name, source_record_id, source_updated_at, retrieved_at
    on public.buildings for each statement
    execute function catalog_import.bump_publication_source_version();
create trigger publication_source_version_addresses
    after insert or update or delete or truncate on public.building_addresses
    for each statement execute function catalog_import.bump_publication_source_version();
create trigger publication_source_version_identifiers
    after insert or update or delete or truncate on public.building_identifiers
    for each statement execute function catalog_import.bump_publication_source_version();
create trigger publication_source_version_evidence
    after insert or update or delete or truncate on catalog_import.building_publication_evidence
    for each statement execute function catalog_import.bump_publication_source_version();
create trigger publication_source_version_import_runs
    after insert or update or delete or truncate on catalog_import.import_runs
    for each statement execute function catalog_import.bump_publication_source_version();
create trigger publication_source_version_watermarks
    after insert or update or delete or truncate on catalog_import.source_watermarks
    for each statement execute function catalog_import.bump_publication_source_version();

grant update on table catalog_import.publication_catalog_state
    to renttruth_catalog_publication_writer;

create function catalog_import.create_publication_plan(
    p_action text,
    p_target_database text,
    p_candidate_limit integer,
    p_compensates_operation_id uuid default null
)
returns table (
    plan_id uuid,
    action text,
    target_database text,
    rules_version integer,
    import_run_id uuid,
    import_snapshot_sha256 text,
    source_version bigint,
    publication_version bigint,
    candidate_count bigint,
    excluded_count bigint,
    exclusion_reasons jsonb,
    candidate_limit integer,
    compensates_operation_id uuid,
    created_at timestamptz,
    expires_at timestamptz
)
language plpgsql
security definer
set search_path = pg_catalog
as $function$
declare
    new_plan_id uuid := gen_random_uuid();
    latest_run record;
    source_generation bigint;
    publication_generation bigint;
    eligible_total bigint;
    excluded_total bigint;
    reason_counts jsonb;
begin
    if p_action not in ('publish', 'unpublish')
       or p_target_database is distinct from current_database()
       or p_candidate_limit is null or p_candidate_limit < 1 or p_candidate_limit > 5000 then
        raise exception 'Invalid publication plan parameters';
    end if;
    if p_compensates_operation_id is not null and p_action <> 'unpublish' then
        raise exception 'Compensation can only unpublish';
    end if;

    perform pg_advisory_xact_lock(20361203, 1);

    select run.id, run.snapshot_sha256, run.rules_version, run.eligible_bins, run.processed_bins
    into latest_run
    from catalog_import.import_runs run
    where run.scope = 'full'
    order by run.committed_at desc, run.id desc
    limit 1;
    if not found or latest_run.id is null or latest_run.rules_version <> 3
       or latest_run.eligible_bins <> latest_run.processed_bins then
        raise exception 'A complete full import using rules version 3 is required';
    end if;

    select state.source_version, state.publication_version
    into source_generation, publication_generation
    from catalog_import.publication_catalog_state state
    where state.singleton;

    insert into catalog_import.publication_plans (
        plan_id, actor, action, target_database, rules_version, import_run_id,
        import_snapshot_sha256, source_version, publication_version, expected_publication_version, candidate_limit,
        compensates_operation_id, expires_at
    ) values (
        new_plan_id, session_user, p_action, p_target_database, 2, latest_run.id,
        latest_run.snapshot_sha256, source_generation, publication_generation, publication_generation,
        p_candidate_limit, p_compensates_operation_id, clock_timestamp() + interval '24 hours'
    );

    if p_compensates_operation_id is not null then
        if not exists (
            select 1 from catalog_import.publication_events event
            where event.operation_id = p_compensates_operation_id
              and event.event_type = 'applied' and event.action = 'publish'
        ) then
            raise exception 'Compensation requires a completed publish operation';
        end if;

        with original as (
            select detail.building_id, detail.bin, detail.resulting_published_at,
                building.published_at as current_published_at
            from catalog_import.publication_event_buildings detail
            join catalog_import.publication_events event
              on event.operation_id = detail.operation_id and event.event_type = 'applied'
            left join public.buildings building on building.id = detail.building_id
            where detail.operation_id = p_compensates_operation_id
              and detail.resulting_published_at is not null
        ),
        classified as (
            select original.*,
                (original.current_published_at is not distinct from original.resulting_published_at) as eligible
            from original
        ),
        ordered as (
            select classified.*,
                row_number() over (order by classified.bin, classified.building_id) as ordinal,
                case when classified.eligible
                    then row_number() over (partition by classified.eligible
                        order by classified.bin, classified.building_id)
                end as candidate_ordinal
            from classified
        )
        insert into catalog_import.publication_plan_rows (
            plan_id, ordinal, candidate_ordinal, building_id, bin, eligible,
            exclusion_reasons, expected_published_at
        )
        select new_plan_id, ordered.ordinal, ordered.candidate_ordinal,
            ordered.building_id, ordered.bin, ordered.eligible,
            case when ordered.eligible then '{}'::text[]
                else array['publication_state_changed_since_operation']::text[] end,
            ordered.current_published_at
        from ordered;
    else
        with address_sets as (
            select address.building_id,
                jsonb_agg(jsonb_build_object(
                    'boroughCode', address.borough_code,
                    'houseNumber', address.house_number,
                    'streetName', address.street_name,
                    'postalCode', address.postal_code,
                    'sourceName', address.source_name,
                    'sourceRecordId', address.source_record_id,
                    'sourceUpdatedAt', address.source_updated_at
                ) order by address.borough_code, address.normalized_house_number,
                    address.normalized_street_name, address.postal_code nulls last, address.id) as rows,
                count(*)::integer as address_count,
                bool_or(address.source_name is distinct from 'NYC PAD (bc8t-ecyu)') as has_unattested_source,
                bool_or(address.source_record_id is not null) as has_changed_provenance,
                bool_or(
                    address.house_number ~ U&'^[\0009-\000D\0020\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]*$'
                    or address.street_name ~ U&'^[\0009-\000D\0020\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]*$'
                ) as has_invalid_address
            from public.building_addresses address
            group by address.building_id
        ),
        identifier_sets as (
            select identifier.building_id,
                jsonb_agg(jsonb_build_object(
                    'identifierType', identifier.identifier_type,
                    'identifierValue', identifier.identifier_value,
                    'sourceName', identifier.source_name,
                    'sourceRecordId', identifier.source_record_id,
                    'sourceUpdatedAt', identifier.source_updated_at
                ) order by identifier.identifier_type) as rows
            from public.building_identifiers identifier
            group by identifier.building_id
        ),
        base as (
            select building.id as building_id, building.published_at,
                bin.identifier_value as bin, bin.verified_at as bin_verified_at,
                bin.source_name as bin_source_name, bin.source_record_id as bin_source_record_id,
                evidence.bin as evidence_bin, evidence.import_run_id as evidence_run_id,
                evidence.rules_version as evidence_rules_version,
                evidence.snapshot_sha256 as evidence_snapshot_sha256,
                evidence.expected_addresses, evidence.expected_identifiers,
                evidence.issues, evidence.verified_address_count,
                coalesce(address_sets.rows, '[]'::jsonb) as current_addresses,
                coalesce(address_sets.address_count, 0) as address_count,
                coalesce(address_sets.has_unattested_source, false) as has_unattested_source,
                coalesce(address_sets.has_changed_provenance, false) as has_changed_provenance,
                coalesce(address_sets.has_invalid_address, false) as has_invalid_address,
                coalesce(identifier_sets.rows, '[]'::jsonb) as current_identifiers
            from public.buildings building
            left join public.building_identifiers bin
              on bin.building_id = building.id and bin.identifier_type = 'bin'
            left join catalog_import.building_publication_evidence evidence
              on evidence.building_id = building.id
            left join address_sets on address_sets.building_id = building.id
            left join identifier_sets on identifier_sets.building_id = building.id
            where (p_action = 'publish' and building.published_at is null)
               or (p_action = 'unpublish' and building.published_at is not null)
        ),
        reason_sets as (
            select base.*,
                case when p_action = 'unpublish' then '{}'::text[]
                else array_remove(array[
                    case when bin is null or bin !~ '^[1-5][0-7][0-9]{5}$'
                        or substring(bin from 2) = '000000'
                        then 'invalid_or_missing_bin' end,
                    case when bin_verified_at is null then 'unverified_bin' end,
                    case when bin_source_name is distinct from 'NYC BUILDING (5zhs-2jue)'
                        or not coalesce(nullif(bin_source_record_id, '') is not null, false)
                        then 'bin_source_not_attested' end,
                    case when evidence_bin is distinct from bin then 'evidence_bin_mismatch' end,
                    case when evidence_run_id is null then 'missing_import_evidence' end,
                    case when evidence_run_id is distinct from latest_run.id
                        or evidence_snapshot_sha256 is distinct from latest_run.snapshot_sha256
                        or evidence_rules_version is distinct from 3
                        then 'stale_or_unsupported_import_evidence' end,
                    case when address_count = 0 then 'no_address' end,
                    case when coalesce(expected_addresses, '[]'::jsonb) is distinct from current_addresses
                        then 'address_set_changed_since_import' end,
                    case when coalesce(verified_address_count, 0) <> address_count
                        then 'address_not_fully_verified' end,
                    case when has_unattested_source then 'address_source_not_attested' end,
                    case when has_changed_provenance then 'address_provenance_changed_since_import' end,
                    case when has_invalid_address then 'invalid_address' end,
                    case when coalesce(expected_identifiers, '[]'::jsonb) is distinct from current_identifiers
                        then 'identifier_set_changed_since_import' end
                ]::text[], null)
                || coalesce((
                    select array_agg(distinct 'import_issue:' || (issue->>'reason')
                        order by 'import_issue:' || (issue->>'reason'))
                    from jsonb_array_elements(coalesce(base.issues, '[]'::jsonb)) issue
                    where issue->>'reason' = any(array[
                        'conflicting_bin', 'duplicate_doitt_id', 'invalid_bin', 'invalid_doitt_id',
                        'invalid_bbl', 'conflicting_bbl', 'conflicting_zip', 'conflicting_borough',
                        'matched_by_bin_only', 'conflicting_point_records', 'point_bin_mismatch',
                        'conflicting_point_identifiers'
                    ])
                ), '{}'::text[])
                end as raw_reasons
            from base
        ),
        classified as (
            select reason_sets.*,
                case when p_action = 'unpublish' then '{}'::text[]
                    else array(
                        select distinct reason
                        from unnest(reason_sets.raw_reasons) as reasons(reason)
                        where reason is not null
                        order by reason
                    )
                end as reasons
            from reason_sets
        ),
        ordered as (
            select classified.*,
                row_number() over (order by classified.bin nulls first, classified.building_id) as ordinal,
                case when cardinality(classified.reasons) = 0
                    then row_number() over (
                        partition by cardinality(classified.reasons) = 0
                        order by classified.bin nulls first, classified.building_id
                    )
                end as candidate_ordinal
            from classified
        )
        insert into catalog_import.publication_plan_rows (
            plan_id, ordinal, candidate_ordinal, building_id, bin, eligible,
            exclusion_reasons, expected_published_at
        )
        select new_plan_id, ordered.ordinal, ordered.candidate_ordinal,
            ordered.building_id, ordered.bin, cardinality(ordered.reasons) = 0,
            ordered.reasons, ordered.published_at
        from ordered;
    end if;

    select count(*) filter (where row.eligible),
        count(*) filter (where not row.eligible)
    into eligible_total, excluded_total
    from catalog_import.publication_plan_rows row
    where row.plan_id = new_plan_id;

    select coalesce(jsonb_object_agg(reason_counts.reason, reason_counts.total), '{}'::jsonb)
    into reason_counts
    from (
        select reason, count(*)::bigint as total
        from catalog_import.publication_plan_rows row
        cross join lateral unnest(row.exclusion_reasons) as reasons(reason)
        where row.plan_id = new_plan_id and not row.eligible
        group by reason
    ) reason_counts;

    update catalog_import.publication_plans plan
    set candidate_count = eligible_total,
        excluded_count = excluded_total,
        exclusion_reasons = reason_counts
    where plan.plan_id = new_plan_id;

    return query
    select plan.plan_id, plan.action, plan.target_database, plan.rules_version,
        plan.import_run_id, plan.import_snapshot_sha256, plan.source_version,
        plan.publication_version, plan.candidate_count, plan.excluded_count,
        plan.exclusion_reasons, plan.candidate_limit, plan.compensates_operation_id,
        plan.created_at, plan.expires_at
    from catalog_import.publication_plans plan
    where plan.plan_id = new_plan_id;
end;
$function$;
alter function catalog_import.create_publication_plan(text, text, integer, uuid)
    owner to renttruth_catalog_publication_writer;

create function catalog_import.read_publication_plan_rows(
    p_plan_id uuid,
    p_after_ordinal bigint,
    p_page_size integer
)
returns table (
    ordinal bigint,
    candidate_ordinal bigint,
    building_id uuid,
    bin text,
    eligible boolean,
    exclusion_reasons text[],
    expected_published_at text
)
language plpgsql
security definer
set search_path = pg_catalog
as $function$
begin
    if p_after_ordinal is null or p_after_ordinal < 0
       or p_page_size is null or p_page_size < 1 or p_page_size > 5000 then
        raise exception 'Invalid publication plan page';
    end if;
    if not exists (
        select 1 from catalog_import.publication_plans plan
        where plan.plan_id = p_plan_id and plan.actor = session_user
          and plan.status in ('building', 'ready', 'applying', 'applied', 'stale')
    ) then
        raise exception 'Publication plan is unavailable to this operator';
    end if;
    return query
    select row.ordinal, row.candidate_ordinal, row.building_id, row.bin,
        row.eligible, row.exclusion_reasons, row.expected_published_at::text
    from catalog_import.publication_plan_rows row
    where row.plan_id = p_plan_id and row.ordinal > p_after_ordinal
    order by row.ordinal
    limit p_page_size;
end;
$function$;
alter function catalog_import.read_publication_plan_rows(uuid, bigint, integer)
    owner to renttruth_catalog_publication_writer;

create function catalog_import.read_publication_plan_batch(
    p_plan_id uuid,
    p_batch integer
)
returns table (
    candidate_ordinal bigint,
    building_id uuid,
    bin text,
    expected_published_at text
)
language plpgsql
security definer
set search_path = pg_catalog
as $function$
declare
    selected_plan catalog_import.publication_plans%rowtype;
    first_ordinal bigint;
    last_ordinal bigint;
begin
    select plan.* into selected_plan
    from catalog_import.publication_plans plan
    where plan.plan_id = p_plan_id and plan.actor = session_user
      and plan.status in ('ready', 'applying')
    for share;
    if not found or p_batch is null or p_batch < 0 then
        raise exception 'Publication plan batch is unavailable';
    end if;
    first_ordinal := p_batch::bigint * selected_plan.candidate_limit + 1;
    last_ordinal := least(
        (p_batch::bigint + 1) * selected_plan.candidate_limit,
        selected_plan.candidate_count
    );
    if last_ordinal < first_ordinal then
        raise exception 'Publication plan batch is out of range';
    end if;
    return query
    select row.candidate_ordinal, row.building_id, row.bin, row.expected_published_at::text
    from catalog_import.publication_plan_rows row
    where row.plan_id = p_plan_id
      and row.candidate_ordinal between first_ordinal and last_ordinal
    order by row.candidate_ordinal;
end;
$function$;
alter function catalog_import.read_publication_plan_batch(uuid, integer)
    owner to renttruth_catalog_publication_writer;

create function catalog_import.read_publication_plan(
    p_plan_id uuid
)
returns table (
    plan_id uuid,
    actor text,
    action text,
    target_database text,
    rules_version integer,
    import_run_id uuid,
    import_snapshot_sha256 text,
    source_version bigint,
    publication_version bigint,
    candidate_limit integer,
    candidate_count bigint,
    excluded_count bigint,
    exclusion_reasons jsonb,
    compensates_operation_id uuid,
    checksum text,
    candidate_list_sha256 text,
    excluded_list_sha256 text,
    status text,
    next_batch integer,
    created_at timestamptz,
    expires_at timestamptz
)
language plpgsql
security definer
set search_path = pg_catalog
as $function$
begin
    return query
    select plan.plan_id, plan.actor, plan.action, plan.target_database,
        plan.rules_version, plan.import_run_id, plan.import_snapshot_sha256,
        plan.source_version, plan.publication_version, plan.candidate_limit,
        plan.candidate_count, plan.excluded_count, plan.exclusion_reasons,
        plan.compensates_operation_id, plan.checksum, plan.candidate_list_sha256,
        plan.excluded_list_sha256, plan.status, plan.next_batch, plan.created_at, plan.expires_at
    from catalog_import.publication_plans plan
    where plan.plan_id = p_plan_id and plan.actor = session_user;
    if not found then
        raise exception 'Publication plan is unavailable to this operator';
    end if;
end;
$function$;
alter function catalog_import.read_publication_plan(uuid)
    owner to renttruth_catalog_publication_writer;

create function catalog_import.seal_publication_plan(
    p_plan_id uuid,
    p_checksum text,
    p_candidate_list_sha256 text,
    p_excluded_list_sha256 text
)
returns void
language plpgsql
security definer
set search_path = pg_catalog
as $function$
begin
    if p_checksum !~ '^[0-9a-f]{64}$'
       or p_candidate_list_sha256 !~ '^[0-9a-f]{64}$'
       or p_excluded_list_sha256 !~ '^[0-9a-f]{64}$' then
        raise exception 'Invalid publication plan checksum';
    end if;
    update catalog_import.publication_plans plan
    set checksum = p_checksum,
        candidate_list_sha256 = p_candidate_list_sha256,
        excluded_list_sha256 = p_excluded_list_sha256,
        status = 'ready'
    where plan.plan_id = p_plan_id and plan.actor = session_user and plan.status = 'building';
    if not found then
        raise exception 'Publication plan cannot be sealed';
    end if;
end;
$function$;
alter function catalog_import.seal_publication_plan(uuid, text, text, text)
    owner to renttruth_catalog_publication_writer;

create function catalog_import.apply_publication_plan_batch(
    p_plan_id uuid,
    p_batch integer,
    p_operation_id uuid,
    p_confirmed_database text,
    p_confirmed_count integer,
    p_confirmed_sha256 text,
    p_candidates jsonb
)
returns integer
language plpgsql
security definer
set search_path = pg_catalog
as $function$
declare
    selected_plan catalog_import.publication_plans%rowtype;
    state_version record;
    expected_count integer;
    updated_count integer;
    next_publication_version bigint;
begin
    perform pg_advisory_xact_lock(20361203, 1);

    select plan.* into selected_plan
    from catalog_import.publication_plans plan
    where plan.plan_id = p_plan_id
    for update;
    if not found or selected_plan.actor <> session_user then
        raise exception 'Publication plan is unavailable to this operator';
    end if;
    if selected_plan.status not in ('ready', 'applying')
       or selected_plan.expires_at <= clock_timestamp()
       or selected_plan.target_database is distinct from current_database()
       or selected_plan.rules_version <> 2
       or selected_plan.checksum is null
       or p_confirmed_database is distinct from selected_plan.target_database
       or p_confirmed_sha256 is distinct from selected_plan.checksum
       or p_batch is null or p_batch <> selected_plan.next_batch
       or p_batch < 0 then
        raise exception 'Publication plan confirmation, status, or batch is invalid';
    end if;

    expected_count := least(
        selected_plan.candidate_limit,
        selected_plan.candidate_count - (p_batch::bigint * selected_plan.candidate_limit)
    )::integer;
    if expected_count < 1 or p_confirmed_count is distinct from expected_count
       or jsonb_typeof(p_candidates) <> 'array'
       or jsonb_array_length(p_candidates) <> expected_count then
        raise exception 'Publication plan confirmation count is invalid';
    end if;

    select state.source_version, state.publication_version
    into state_version
    from catalog_import.publication_catalog_state state
    where state.singleton
    for update;
    if state_version.source_version <> selected_plan.source_version
       or state_version.publication_version <> selected_plan.expected_publication_version then
        update catalog_import.publication_plans
        set status = 'stale'
        where plan_id = p_plan_id;
        raise exception 'Publication plan is stale; generate a new dry-run';
    end if;

    if (select count(distinct candidate.building_id)
        from jsonb_to_recordset(p_candidates)
            candidate(building_id uuid, state_sha256 text))
       <> expected_count
       or exists (
           select 1 from jsonb_to_recordset(p_candidates)
               candidate(building_id uuid, state_sha256 text)
           where candidate.building_id is null or candidate.state_sha256 !~ '^[0-9a-f]{64}$'
       )
       or exists (
           select 1
           from catalog_import.publication_plan_rows row
           left join jsonb_to_recordset(p_candidates)
               candidate(building_id uuid, state_sha256 text)
             on candidate.building_id = row.building_id
           where row.plan_id = p_plan_id and row.eligible
             and row.candidate_ordinal > (p_batch::bigint * selected_plan.candidate_limit)
             and row.candidate_ordinal <= ((p_batch::bigint + 1) * selected_plan.candidate_limit)
             and candidate.building_id is null
       )
       or exists (
           select 1
           from jsonb_to_recordset(p_candidates)
               candidate(building_id uuid, state_sha256 text)
           left join catalog_import.publication_plan_rows row
             on row.plan_id = p_plan_id and row.building_id = candidate.building_id
            and row.eligible
            and row.candidate_ordinal > (p_batch::bigint * selected_plan.candidate_limit)
            and row.candidate_ordinal <= ((p_batch::bigint + 1) * selected_plan.candidate_limit)
           where row.building_id is null
       ) then
        raise exception 'Publication candidate batch does not match the sealed snapshot';
    end if;

    if exists (
        select 1
        from jsonb_to_recordset(p_candidates)
            candidate(building_id uuid, state_sha256 text)
        join catalog_import.publication_plan_rows row
          on row.plan_id = p_plan_id and row.building_id = candidate.building_id
        left join public.buildings building on building.id = row.building_id
        where building.id is null
           or building.published_at is distinct from row.expected_published_at
    ) then
        update catalog_import.publication_plans
        set status = 'stale'
        where plan_id = p_plan_id;
        raise exception 'Publication plan is stale; generate a new dry-run';
    end if;

    if exists (
        select 1 from catalog_import.publication_events event
        where event.operation_id = p_operation_id
    ) then
        raise exception 'Publication operation identifier has already been used';
    end if;

    insert into catalog_import.publication_events (
        operation_id, event_type, action, actor, target_database, rules_version,
        candidate_count, candidates_sha256, compensates_operation_id
    ) values (
        p_operation_id, 'started', selected_plan.action, session_user,
        selected_plan.target_database, selected_plan.rules_version,
        expected_count, selected_plan.checksum, selected_plan.compensates_operation_id
    );

    insert into catalog_import.publication_event_buildings (
        operation_id, building_id, bin, previous_published_at,
        resulting_published_at, state_sha256
    )
    select p_operation_id, row.building_id, row.bin, row.expected_published_at,
        case when selected_plan.action = 'publish' then transaction_timestamp() else null end,
        candidate.state_sha256
    from catalog_import.publication_plan_rows row
    join jsonb_to_recordset(p_candidates)
        candidate(building_id uuid, state_sha256 text)
      on candidate.building_id = row.building_id
    where row.plan_id = p_plan_id and row.eligible
      and row.candidate_ordinal > (p_batch::bigint * selected_plan.candidate_limit)
      and row.candidate_ordinal <= ((p_batch::bigint + 1) * selected_plan.candidate_limit);
    if not found then
        raise exception 'Publication journal details were not recorded';
    end if;

    update public.buildings building
    set published_at = case
        when selected_plan.action = 'publish' then transaction_timestamp()
        else null
    end
    from jsonb_to_recordset(p_candidates)
        candidate(building_id uuid, state_sha256 text)
    where building.id = candidate.building_id
      and exists (
          select 1 from catalog_import.publication_plan_rows row
          where row.plan_id = p_plan_id and row.building_id = building.id
            and row.eligible and row.expected_published_at is not distinct from building.published_at
            and row.candidate_ordinal > (p_batch::bigint * selected_plan.candidate_limit)
            and row.candidate_ordinal <= ((p_batch::bigint + 1) * selected_plan.candidate_limit)
      );
    get diagnostics updated_count = row_count;
    if updated_count <> expected_count then
        raise exception 'Publication plan is stale';
    end if;

    if selected_plan.action = 'publish'
       and exists (
           select 1
           from jsonb_to_recordset(p_candidates)
               candidate(building_id uuid, state_sha256 text)
           where not catalog_import.building_is_publishable(candidate.building_id)
       ) then
        raise exception 'Publication eligibility changed';
    end if;

    if selected_plan.action = 'publish'
       and exists (
           select 1
           from jsonb_to_recordset(p_candidates)
               candidate(building_id uuid, state_sha256 text)
           join catalog_import.building_publication_evidence evidence
             on evidence.building_id = candidate.building_id
           cross join lateral jsonb_array_elements(evidence.issues) issue
           where issue->>'reason' in (
               'conflicting_point_records', 'point_bin_mismatch', 'conflicting_point_identifiers'
           )
       ) then
        raise exception 'Publication evidence contains unresolved point conflicts';
    end if;

    update catalog_import.publication_catalog_state
    set publication_version = publication_version + 1
    where singleton
    returning publication_version into next_publication_version;

    update catalog_import.publication_plans
    set expected_publication_version = next_publication_version,
        next_batch = next_batch + 1,
        status = case
            when (next_batch + 1)::bigint * candidate_limit >= candidate_count then 'applied'
            else 'applying'
        end
    where plan_id = p_plan_id;

    insert into catalog_import.publication_events (
        operation_id, event_type, action, actor, target_database, rules_version,
        candidate_count, candidates_sha256, compensates_operation_id
    ) values (
        p_operation_id, 'applied', selected_plan.action, session_user,
        selected_plan.target_database, selected_plan.rules_version,
        expected_count, selected_plan.checksum, selected_plan.compensates_operation_id
    );

    return updated_count;
end;
$function$;
alter function catalog_import.apply_publication_plan_batch(uuid, integer, uuid, text, integer, text, jsonb)
    owner to renttruth_catalog_publication_writer;

create function catalog_import.record_publication_plan_failure(
    p_plan_id uuid,
    p_operation_id uuid,
    p_batch integer,
    p_confirmed_count integer,
    p_confirmed_sha256 text,
    p_reason text
)
returns void
language plpgsql
security definer
set search_path = pg_catalog
as $function$
declare
    selected_plan catalog_import.publication_plans%rowtype;
    failed_count integer;
begin
    select plan.* into selected_plan
    from catalog_import.publication_plans plan
    where plan.plan_id = p_plan_id and plan.actor = session_user;
    if not found or selected_plan.checksum is null
       or selected_plan.checksum is distinct from p_confirmed_sha256
       or p_batch is distinct from selected_plan.next_batch
       or exists (
           select 1 from catalog_import.publication_events event
           where event.operation_id = p_operation_id
       ) then
        raise exception 'Publication failure audit does not match the plan';
    end if;
    failed_count := least(
        selected_plan.candidate_limit,
        selected_plan.candidate_count - (p_batch::bigint * selected_plan.candidate_limit)
    )::integer;
    if failed_count < 1 or failed_count is distinct from p_confirmed_count then
        raise exception 'Publication failure audit count does not match the plan';
    end if;
    insert into catalog_import.publication_events (
        operation_id, event_type, action, actor, target_database, rules_version,
        candidate_count, candidates_sha256, compensates_operation_id, detail
    ) values (
        p_operation_id, 'failed', selected_plan.action, session_user,
        selected_plan.target_database, selected_plan.rules_version,
        failed_count, selected_plan.checksum, selected_plan.compensates_operation_id,
        jsonb_build_object('batch', p_batch, 'reason', left(coalesce(p_reason, 'unknown failure'), 2000))
    );
end;
$function$;
alter function catalog_import.record_publication_plan_failure(uuid, uuid, integer, integer, text, text)
    owner to renttruth_catalog_publication_writer;

alter function catalog_import.apply_publication_state(
    uuid, text, text, integer, integer, text, text, integer, text, uuid, timestamptz, jsonb
) owner to renttruth_catalog_publication_writer;
revoke all privileges on function catalog_import.apply_publication_state(
    uuid, text, text, integer, integer, text, text, integer, text, uuid, timestamptz, jsonb
) from public, anon, authenticated, renttruth_catalog_publisher;
revoke insert on table catalog_import.publication_events,
    catalog_import.publication_event_buildings
from renttruth_catalog_publisher;
revoke select on table catalog_import.publication_events,
    catalog_import.publication_event_buildings
from renttruth_catalog_publisher;
revoke update (published_at) on public.buildings from renttruth_catalog_publisher;

revoke create on schema catalog_import from renttruth_catalog_publication_writer;
revoke all privileges on function
    catalog_import.create_publication_plan(text, text, integer, uuid),
    catalog_import.read_publication_plan_rows(uuid, bigint, integer),
    catalog_import.read_publication_plan_batch(uuid, integer),
    catalog_import.read_publication_plan(uuid),
    catalog_import.seal_publication_plan(uuid, text, text, text),
    catalog_import.apply_publication_plan_batch(uuid, integer, uuid, text, integer, text, jsonb),
    catalog_import.record_publication_plan_failure(uuid, uuid, integer, integer, text, text)
from public, anon, authenticated, service_role;

grant execute on function catalog_import.create_publication_plan(text, text, integer, uuid),
    catalog_import.read_publication_plan_rows(uuid, bigint, integer),
catalog_import.read_publication_plan_batch(uuid, integer),
    catalog_import.read_publication_plan(uuid),
    catalog_import.seal_publication_plan(uuid, text, text, text),
    catalog_import.apply_publication_plan_batch(uuid, integer, uuid, text, integer, text, jsonb),
    catalog_import.record_publication_plan_failure(uuid, uuid, integer, integer, text, text)
to renttruth_catalog_publisher;

commit;
