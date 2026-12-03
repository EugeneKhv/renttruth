begin;

create table public.buildings (
    id uuid primary key default gen_random_uuid(),
    latitude double precision,
    longitude double precision,
    source_name text not null check (btrim(source_name) <> ''),
    source_record_id text check (btrim(source_record_id) <> ''),
    source_updated_at timestamptz,
    retrieved_at timestamptz not null,
    published_at timestamptz,
    constraint buildings_location_check check (
        (latitude is null and longitude is null)
        or (
            latitude is not null and longitude is not null
            and latitude between -90 and 90
            and longitude between -180 and 180
        )
    )
);

create table public.building_identifiers (
    building_id uuid not null references public.buildings (id) on delete cascade,
    identifier_type text not null,
    identifier_value text not null,
    source_name text not null check (btrim(source_name) <> ''),
    source_record_id text check (btrim(source_record_id) <> ''),
    source_updated_at timestamptz,
    retrieved_at timestamptz not null,
    verified_at timestamptz,
    primary key (building_id, identifier_type),
    constraint building_identifiers_value_check check (
        case identifier_type
            when 'bin' then
                identifier_value ~ '^[1-5][0-7][0-9]{5}$'
                and substring(identifier_value from 2) <> '000000'
                and verified_at is not null
            when 'base_bbl' then
                identifier_value ~ '^[1-5][0-9]{9}$'
                and substring(identifier_value from 2) <> '000000000'
            when 'mappluto_bbl' then
                identifier_value ~ '^[1-5][0-9]{9}$'
                and substring(identifier_value from 2) <> '000000000'
            else false
        end
    )
);

-- BIN identifies a building. A BBL can be shared by several buildings.
create unique index building_identifiers_bin_unique
    on public.building_identifiers (identifier_value)
    where identifier_type = 'bin';

create index building_identifiers_bbl_lookup
    on public.building_identifiers (identifier_value)
    where identifier_type in ('base_bbl', 'mappluto_bbl');

create table public.building_addresses (
    id uuid primary key default gen_random_uuid(),
    building_id uuid not null references public.buildings (id) on delete cascade,
    borough_code smallint not null check (borough_code between 1 and 5),
    house_number text not null check (btrim(house_number) <> ''),
    street_name text not null check (btrim(street_name) <> ''),
    postal_code text check (postal_code ~ '^[0-9]{5}$'),
    is_primary boolean not null default false,
    source_name text not null check (btrim(source_name) <> ''),
    source_record_id text check (btrim(source_record_id) <> ''),
    source_updated_at timestamptz,
    retrieved_at timestamptz not null
);

-- A physical address can identify more than one building.
create unique index building_addresses_per_building_unique
    on public.building_addresses (
        building_id, borough_code,
        lower(regexp_replace(btrim(house_number), '[[:space:]]+', ' ', 'g')),
        lower(regexp_replace(btrim(street_name), '[[:space:]]+', ' ', 'g'))
    );

create unique index building_addresses_primary_unique
    on public.building_addresses (building_id)
    where is_primary;

create index building_addresses_lookup
    on public.building_addresses (
        lower(regexp_replace(btrim(street_name), '[[:space:]]+', ' ', 'g')),
        lower(regexp_replace(btrim(house_number), '[[:space:]]+', ' ', 'g')),
        borough_code
    );

alter table public.buildings enable row level security;
alter table public.building_identifiers enable row level security;
alter table public.building_addresses enable row level security;

revoke all privileges on table
    public.buildings, public.building_identifiers, public.building_addresses
    from public, anon, authenticated, service_role;

grant select on table
    public.buildings, public.building_identifiers, public.building_addresses
    to anon, authenticated;

grant select, insert, update, delete on table
    public.buildings, public.building_identifiers, public.building_addresses
    to service_role;

create policy buildings_public_read
    on public.buildings for select to anon, authenticated
    using (published_at is not null and published_at <= now());

create policy building_identifiers_public_read
    on public.building_identifiers for select to anon, authenticated
    using (
        exists (
            select 1
            from public.buildings as building
            where building.id = building_identifiers.building_id
        )
    );

create policy building_addresses_public_read
    on public.building_addresses for select to anon, authenticated
    using (
        exists (
            select 1
            from public.buildings as building
            where building.id = building_addresses.building_id
        )
    );

commit;
