begin;

create schema catalog_import;

create table catalog_import.source_watermarks (
    dataset_id text primary key check (dataset_id in ('5zhs-2jue', 'u9wf-3gbt', 'bc8t-ecyu')),
    revision text not null check (btrim(revision) <> ''),
    released_at timestamptz not null check (isfinite(released_at)),
    sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
    record_count bigint not null check (record_count > 0),
    applied_at timestamptz not null default statement_timestamp()
);

alter table catalog_import.source_watermarks enable row level security;

revoke all privileges on schema catalog_import from public, anon, authenticated, service_role;
revoke all privileges on table catalog_import.source_watermarks from public, anon, authenticated, service_role;

grant usage on schema catalog_import to service_role;
grant select, insert, update on table catalog_import.source_watermarks to service_role;

commit;
