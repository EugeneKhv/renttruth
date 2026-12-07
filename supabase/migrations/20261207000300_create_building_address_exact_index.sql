begin;

alter table public.building_addresses
    add column normalized_house_number text generated always as (
        lower(regexp_replace(btrim(house_number), '[[:space:]]+', ' ', 'g'))
    ) stored,
    add column normalized_street_name text generated always as (
        lower(regexp_replace(btrim(street_name), '[[:space:]]+', ' ', 'g'))
    ) stored;

create index building_addresses_exact_lookup
    on public.building_addresses (
        normalized_house_number,
        normalized_street_name,
        borough_code,
        postal_code
    );

commit;
