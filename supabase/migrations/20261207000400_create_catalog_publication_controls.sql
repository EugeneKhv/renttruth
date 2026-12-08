begin;

create role renttruth_catalog_publisher nologin nobypassrls;
create role renttruth_catalog_public_view_owner nologin nobypassrls;

create table catalog_import.building_publication_evidence (
    building_id uuid primary key references public.buildings (id) on delete cascade,
    bin text not null,
    import_run_id uuid not null references catalog_import.import_runs (id),
    rules_version integer not null check (rules_version > 0),
    snapshot_sha256 text not null check (snapshot_sha256 ~ '^[0-9a-f]{64}$'),
    expected_addresses jsonb not null check (jsonb_typeof(expected_addresses) = 'array'),
    expected_identifiers jsonb not null check (jsonb_typeof(expected_identifiers) = 'array'),
    issues jsonb not null check (jsonb_typeof(issues) = 'array'),
    verified_address_count integer not null check (verified_address_count >= 0),
    recorded_at timestamptz not null default statement_timestamp()
);

create table catalog_import.publication_events (
    event_id uuid primary key default gen_random_uuid(),
    operation_id uuid not null,
    event_type text not null check (event_type in ('started', 'applied', 'failed')),
    action text not null check (action in ('publish', 'unpublish')),
    actor text not null,
    target_database text not null,
    rules_version integer not null check (rules_version > 0),
    candidate_count integer not null check (candidate_count >= 0),
    candidates_sha256 text not null check (candidates_sha256 ~ '^[0-9a-f]{64}$'),
    compensates_operation_id uuid,
    detail jsonb not null default '{}'::jsonb,
    happened_at timestamptz not null default clock_timestamp()
);

create index publication_events_operation_idx
    on catalog_import.publication_events (operation_id, happened_at);

create table catalog_import.publication_event_buildings (
    operation_id uuid not null,
    building_id uuid not null,
    bin text not null,
    previous_published_at timestamptz,
    resulting_published_at timestamptz,
    state_sha256 text not null check (state_sha256 ~ '^[0-9a-f]{64}$'),
    primary key (operation_id, building_id)
);

alter table catalog_import.building_publication_evidence enable row level security;
alter table catalog_import.publication_events enable row level security;
alter table catalog_import.publication_event_buildings enable row level security;

revoke all privileges on schema catalog_import from public, anon, authenticated, renttruth_catalog_reader;
revoke all privileges on table
    catalog_import.building_publication_evidence,
    catalog_import.publication_events,
    catalog_import.publication_event_buildings
from public, anon, authenticated, renttruth_catalog_reader, service_role;

grant usage on schema catalog_import to renttruth_catalog_publisher;
grant select on table catalog_import.import_runs, catalog_import.source_watermarks,
    catalog_import.building_publication_evidence,
    catalog_import.publication_events,
    catalog_import.publication_event_buildings
to renttruth_catalog_publisher;
grant insert on table catalog_import.publication_events,
    catalog_import.publication_event_buildings
to renttruth_catalog_publisher;
grant select, insert, update on table catalog_import.building_publication_evidence to service_role;

create policy import_runs_publisher_read
    on catalog_import.import_runs for select to renttruth_catalog_publisher
    using (true);
create policy source_watermarks_publisher_read
    on catalog_import.source_watermarks for select to renttruth_catalog_publisher
    using (true);
create policy publication_evidence_publisher_read
    on catalog_import.building_publication_evidence for select to renttruth_catalog_publisher
    using (true);
create policy publication_events_publisher_read
    on catalog_import.publication_events for select to renttruth_catalog_publisher
    using (true);
create policy publication_events_publisher_insert
    on catalog_import.publication_events for insert to renttruth_catalog_publisher
    with check (true);
create policy publication_event_buildings_publisher_read
    on catalog_import.publication_event_buildings for select to renttruth_catalog_publisher
    using (true);
create policy publication_event_buildings_publisher_insert
    on catalog_import.publication_event_buildings for insert to renttruth_catalog_publisher
    with check (true);

create policy buildings_catalog_publisher_read
    on public.buildings for select to renttruth_catalog_publisher
    using (true);
create policy buildings_catalog_publisher_update
    on public.buildings for update to renttruth_catalog_publisher
    using (true) with check (true);
create policy building_identifiers_catalog_publisher_read
    on public.building_identifiers for select to renttruth_catalog_publisher
    using (true);
create policy building_addresses_catalog_publisher_read
    on public.building_addresses for select to renttruth_catalog_publisher
    using (true);

grant usage on schema public to renttruth_catalog_publisher;
grant select on table public.buildings, public.building_identifiers, public.building_addresses
    to renttruth_catalog_publisher;
grant update (published_at) on public.buildings to renttruth_catalog_publisher;

grant usage, create on schema public to renttruth_catalog_public_view_owner;
grant select on table public.buildings, public.building_identifiers, public.building_addresses
    to renttruth_catalog_public_view_owner;
grant usage on schema catalog_import to renttruth_catalog_public_view_owner;
grant select on table catalog_import.import_runs, catalog_import.building_publication_evidence
    to renttruth_catalog_public_view_owner;
create policy import_runs_public_view_owner_read
    on catalog_import.import_runs for select to renttruth_catalog_public_view_owner
    using (true);
create policy publication_evidence_public_view_owner_read
    on catalog_import.building_publication_evidence for select to renttruth_catalog_public_view_owner
    using (true);

grant create on schema catalog_import to renttruth_catalog_publisher;
create function catalog_import.building_is_publishable(target_building_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog
as $function$
    select exists (
        select 1
        from public.buildings building
        join public.building_identifiers bin
          on bin.building_id = building.id
         and bin.identifier_type = 'bin'
         and bin.verified_at is not null
         and bin.source_name = 'NYC BUILDING (5zhs-2jue)'
         and nullif(btrim(bin.source_record_id), '') is not null
        join catalog_import.building_publication_evidence evidence
          on evidence.building_id = building.id
        join catalog_import.import_runs run
          on run.id = evidence.import_run_id
         and run.scope = 'full'
         and run.rules_version = 3
         and run.eligible_bins = run.processed_bins
         and run.id = (
             select latest.id from catalog_import.import_runs latest
             where latest.scope = 'full'
             order by latest.committed_at desc, latest.id desc
             limit 1
         )
        where building.id = target_building_id
          and building.published_at is not null
          and building.published_at <= statement_timestamp()
          and evidence.bin = bin.identifier_value
          and evidence.rules_version = 3
          and evidence.snapshot_sha256 = run.snapshot_sha256
          and evidence.verified_address_count > 0
          and evidence.verified_address_count = jsonb_array_length(evidence.expected_addresses)
          and evidence.expected_addresses = coalesce((
              select jsonb_agg(jsonb_build_object(
                  'boroughCode', address.borough_code,
                  'houseNumber', address.house_number,
                  'streetName', address.street_name,
                  'postalCode', address.postal_code,
                  'sourceName', address.source_name,
                  'sourceRecordId', address.source_record_id,
                  'sourceUpdatedAt', address.source_updated_at
              ) order by address.borough_code, address.normalized_house_number,
                  address.normalized_street_name, address.postal_code nulls last, address.id)
              from public.building_addresses address
              where address.building_id = building.id
          ), '[]'::jsonb)
          and evidence.expected_identifiers = coalesce((
              select jsonb_agg(jsonb_build_object(
                  'identifierType', identifier.identifier_type,
                  'identifierValue', identifier.identifier_value,
                  'sourceName', identifier.source_name,
                  'sourceRecordId', identifier.source_record_id,
                  'sourceUpdatedAt', identifier.source_updated_at
              ) order by identifier.identifier_type)
              from public.building_identifiers identifier
              where identifier.building_id = building.id
          ), '[]'::jsonb)
          and not exists (
              select 1
              from jsonb_array_elements(evidence.issues) issue
              where issue->>'reason' in (
                  'conflicting_bin', 'duplicate_doitt_id', 'invalid_bin', 'invalid_doitt_id',
                  'invalid_bbl', 'conflicting_bbl', 'conflicting_zip', 'conflicting_borough',
                  'matched_by_bin_only'
              )
          )
          and exists (
              select 1 from public.building_addresses address
              where address.building_id = building.id
                and address.source_name = 'NYC PAD (bc8t-ecyu)'
          )
    );
$function$;
alter function catalog_import.building_is_publishable(uuid) owner to renttruth_catalog_publisher;
revoke create on schema catalog_import from renttruth_catalog_publisher;
revoke all privileges on function catalog_import.building_is_publishable(uuid) from public, anon, authenticated;
grant execute on function catalog_import.building_is_publishable(uuid)
    to renttruth_catalog_reader, renttruth_catalog_public_view_owner;

drop policy buildings_catalog_reader_select on public.buildings;
create policy buildings_catalog_reader_select
    on public.buildings for select to renttruth_catalog_reader
    using (catalog_import.building_is_publishable(id));

create policy buildings_public_view_owner_read
    on public.buildings for select to renttruth_catalog_public_view_owner
    using (published_at is not null and published_at <= statement_timestamp());
create policy building_identifiers_public_view_owner_read
    on public.building_identifiers for select to renttruth_catalog_public_view_owner
    using (exists (
        select 1 from public.buildings building
        where building.id = building_identifiers.building_id
          and building.published_at is not null
          and building.published_at <= statement_timestamp()
    ));
create policy building_addresses_public_view_owner_read
    on public.building_addresses for select to renttruth_catalog_public_view_owner
    using (exists (
        select 1 from public.buildings building
        where building.id = building_addresses.building_id
          and building.published_at is not null
          and building.published_at <= statement_timestamp()
    ));

create view public.catalog_public_building_profiles
with (security_barrier = true)
as
select bin.identifier_value as bin,
    base.identifier_value as base_bbl,
    mappluto.identifier_value as mappluto_bbl,
    building.latitude,
    building.longitude,
    (
        select jsonb_build_object(
            'houseNumber', address.house_number,
            'streetName', address.street_name,
            'boroughCode', address.borough_code,
            'postalCode', address.postal_code,
            'sourceName', address.source_name,
            'sourceUpdatedAt', address.source_updated_at
        )
        from public.building_addresses address
        where address.building_id = building.id and address.is_primary
        order by address.id
        limit 1
    ) as primary_address,
    coalesce((
        select jsonb_agg(jsonb_build_object(
            'houseNumber', address.house_number,
            'streetName', address.street_name,
            'boroughCode', address.borough_code,
            'postalCode', address.postal_code,
            'sourceName', address.source_name,
            'sourceUpdatedAt', address.source_updated_at
        ) order by address.is_primary desc, address.borough_code,
            address.normalized_house_number, address.normalized_street_name,
            address.postal_code nulls last)
        from public.building_addresses address
        where address.building_id = building.id
    ), '[]'::jsonb) as addresses,
    coalesce((
        select jsonb_agg(source order by source->>'sourceName', source->>'sourceUpdatedAt')
        from (
            select distinct jsonb_build_object(
                'sourceName', source_name,
                'sourceUpdatedAt', source_updated_at
            ) as source
            from (
                select building.source_name as source_name, building.source_updated_at as source_updated_at
                union all
                select identifier.source_name, identifier.source_updated_at
                from public.building_identifiers identifier
                where identifier.building_id = building.id
                union all
                select address.source_name, address.source_updated_at
                from public.building_addresses address
                where address.building_id = building.id
            ) sources
            where source_name is not null
        ) distinct_sources
    ), '[]'::jsonb) as sources
from public.buildings building
join public.building_identifiers bin
  on bin.building_id = building.id
 and bin.identifier_type = 'bin'
 and bin.verified_at is not null
left join public.building_identifiers base
  on base.building_id = building.id and base.identifier_type = 'base_bbl'
left join public.building_identifiers mappluto
  on mappluto.building_id = building.id and mappluto.identifier_type = 'mappluto_bbl'
where building.published_at is not null
  and building.published_at <= statement_timestamp()
  and exists (
      select 1
      from catalog_import.building_publication_evidence evidence
      join catalog_import.import_runs run
        on run.id = evidence.import_run_id
       and run.scope = 'full'
       and run.rules_version = 3
       and run.eligible_bins = run.processed_bins
       and run.id = (
           select latest.id from catalog_import.import_runs latest
           where latest.scope = 'full'
           order by latest.committed_at desc, latest.id desc
           limit 1
       )
      where evidence.building_id = building.id
        and evidence.bin = bin.identifier_value
        and evidence.bin = bin.identifier_value
        and evidence.rules_version = 3
        and evidence.snapshot_sha256 = run.snapshot_sha256
        and evidence.verified_address_count > 0
        and evidence.verified_address_count = jsonb_array_length(evidence.expected_addresses)
        and evidence.expected_addresses = coalesce((
            select jsonb_agg(jsonb_build_object(
                'boroughCode', address.borough_code,
                'houseNumber', address.house_number,
                'streetName', address.street_name,
                'postalCode', address.postal_code,
                'sourceName', address.source_name,
                'sourceRecordId', address.source_record_id,
                'sourceUpdatedAt', address.source_updated_at
            ) order by address.borough_code, address.normalized_house_number,
                address.normalized_street_name, address.postal_code nulls last, address.id)
            from public.building_addresses address
            where address.building_id = building.id
        ), '[]'::jsonb)
        and evidence.expected_identifiers = coalesce((
            select jsonb_agg(jsonb_build_object(
                'identifierType', identifier.identifier_type,
                'identifierValue', identifier.identifier_value,
                'sourceName', identifier.source_name,
                'sourceRecordId', identifier.source_record_id,
                'sourceUpdatedAt', identifier.source_updated_at
            ) order by identifier.identifier_type)
            from public.building_identifiers identifier
            where identifier.building_id = building.id
        ), '[]'::jsonb)
        and not exists (
            select 1
            from jsonb_array_elements(evidence.issues) issue
            where issue->>'reason' in (
                'conflicting_bin', 'duplicate_doitt_id', 'invalid_bin', 'invalid_doitt_id',
                'invalid_bbl', 'conflicting_bbl', 'conflicting_zip', 'conflicting_borough',
                'matched_by_bin_only'
            )
        )
        and exists (
            select 1 from public.building_addresses address
            where address.building_id = building.id
              and address.source_name = 'NYC PAD (bc8t-ecyu)'
        )
  )
  and exists (
      select 1 from public.building_addresses address
      where address.building_id = building.id
  );

alter view public.catalog_public_building_profiles owner to renttruth_catalog_public_view_owner;
revoke create on schema public from renttruth_catalog_public_view_owner;
revoke all privileges on table
    public.buildings, public.building_identifiers, public.building_addresses
from public, anon, authenticated;
grant select on public.catalog_public_building_profiles to anon, authenticated;
grant select on public.catalog_public_building_profiles to renttruth_catalog_reader;
grant usage on schema catalog_import to service_role;

commit;
