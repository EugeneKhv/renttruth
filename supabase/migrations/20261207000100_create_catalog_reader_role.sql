begin;

create role renttruth_catalog_reader nologin nobypassrls;

grant usage on schema public to renttruth_catalog_reader;
grant select on table
    public.buildings,
    public.building_addresses,
    public.building_identifiers
to renttruth_catalog_reader;

create policy buildings_catalog_reader_select
    on public.buildings for select to renttruth_catalog_reader
    using (published_at is not null and published_at <= now());

create policy building_addresses_catalog_reader_select
    on public.building_addresses for select to renttruth_catalog_reader
    using (
        exists (
            select 1
            from public.buildings as building
            where building.id = building_addresses.building_id
              and building.published_at is not null
              and building.published_at <= now()
        )
    );

create policy building_identifiers_catalog_reader_select
    on public.building_identifiers for select to renttruth_catalog_reader
    using (
        exists (
            select 1
            from public.buildings as building
            where building.id = building_identifiers.building_id
              and building.published_at is not null
              and building.published_at <= now()
        )
    );

revoke all privileges on schema catalog_import from renttruth_catalog_reader;
revoke all privileges on all tables in schema catalog_import from renttruth_catalog_reader;

commit;
