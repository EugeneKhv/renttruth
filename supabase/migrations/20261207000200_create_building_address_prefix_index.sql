begin;

alter table public.building_addresses
    add column normalized_prefix_address text generated always as (
        lower(regexp_replace(btrim(house_number || ' ' || street_name), '[[:space:]]+', ' ', 'g'))
    ) stored;

create index building_addresses_normalized_prefix_lookup
    on public.building_addresses (
        normalized_prefix_address text_pattern_ops
    );

commit;
