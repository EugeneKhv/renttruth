begin;

create table catalog_import.import_runs (
    id uuid primary key default gen_random_uuid(),
    scope text not null check (scope in ('pilot', 'full')),
    snapshot_sha256 text not null check (snapshot_sha256 ~ '^[0-9a-f]{64}$'),
    rules_version integer not null check (rules_version > 0),
    eligible_bins bigint not null check (eligible_bins > 0),
    processed_bins bigint not null check (processed_bins > 0 and processed_bins <= eligible_bins),
    inserted_buildings bigint not null check (inserted_buildings >= 0),
    updated_buildings bigint not null check (updated_buildings >= 0),
    unchanged_buildings bigint not null check (unchanged_buildings >= 0),
    started_at timestamptz not null default transaction_timestamp(),
    committed_at timestamptz not null default statement_timestamp(),
    constraint import_runs_scope_completeness check (
        (scope = 'full' and processed_bins = eligible_bins)
        or (scope = 'pilot' and processed_bins = 100)
    ),
    constraint import_runs_building_totals check (
        inserted_buildings + updated_buildings + unchanged_buildings = processed_bins
    ),
    constraint import_runs_time_order check (committed_at >= started_at)
);

create index import_runs_scope_snapshot_idx on catalog_import.import_runs (scope, snapshot_sha256, rules_version);

alter table catalog_import.import_runs enable row level security;

revoke all privileges on table catalog_import.import_runs from public, anon, authenticated, service_role;
grant select, insert on table catalog_import.import_runs to service_role;

commit;
