begin;

-- Disposable cache of normalized external city data. No personal information.
create role renttruth_city_cache_owner nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
create role renttruth_city_cache nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;

create schema rt_city_cache;
revoke all on schema rt_city_cache from public;

-- UNLOGGED: no WAL traffic; the content is emptied after a crash, which is acceptable.
create unlogged table rt_city_cache.entries (
    cache_key text primary key check (cache_key ~ '^v1:[a-z0-9-]{1,60}:[0-9]{1,4}:[A-Za-z0-9.,_-]{1,80}$'),
    source_id text not null check (source_id ~ '^[a-z0-9-]{1,40}$'),
    payload text not null check (octet_length(payload) <= 262144),
    stored_at timestamptz not null default clock_timestamp(),
    fresh_until timestamptz not null,
    stale_until timestamptz not null,
    check (fresh_until <= stale_until and stale_until <= stored_at + interval '91 days')
) with (autovacuum_vacuum_scale_factor = 0.05, autovacuum_vacuum_threshold = 100);

create index entries_stale_until on rt_city_cache.entries (stale_until);
create index entries_stored_at on rt_city_cache.entries (stored_at, cache_key);

create function rt_city_cache.fetch(key text)
returns table (payload text, fresh_until timestamptz, stale_until timestamptz)
language sql stable security definer set search_path = pg_catalog as $$
    select e.payload, e.fresh_until, e.stale_until
    from rt_city_cache.entries e
    where e.cache_key = key and e.stale_until > clock_timestamp();
$$;

-- Physical size includes indexes, TOAST and dead rows. Writing stops at 1900 MiB,
-- which leaves room under 2 GiB for writers that passed the check together.
create function rt_city_cache.store(key text, source text, body text, fresh timestamptz, stale timestamptz)
returns boolean language plpgsql security definer set search_path = pg_catalog as $$
begin
    if pg_total_relation_size('rt_city_cache.entries') >= 1992294400 then
        return false;
    end if;
    insert into rt_city_cache.entries as e (cache_key, source_id, payload, fresh_until, stale_until)
    values (key, source, body, fresh, stale)
    on conflict (cache_key) do update
        set source_id = excluded.source_id, payload = excluded.payload, stored_at = excluded.stored_at,
            fresh_until = excluded.fresh_until, stale_until = excluded.stale_until;
    return true;
end;
$$;

-- Removes expired entries, then the oldest ones above the logical payload limit
-- (at most 1 GiB, leaving room for indexes and dead rows). Each call handles at
-- most 10000 rows of each kind so that it fits the caller's statement timeout.
-- DELETE does not shrink files, so an oversized relation is truncated: the cache
-- is rebuilt on demand.
create function rt_city_cache.maintain(payload_limit bigint default 1073741824)
returns table (removed bigint, entries bigint, payload_bytes bigint, total_bytes bigint, truncated boolean)
language plpgsql security definer set search_path = pg_catalog as $$
declare
    batch constant integer := 10000;
    expired bigint := 0;
    evicted bigint := 0;
    freed bigint := 0;
    kept bigint := 0;
    used bigint := 0;
    excess bigint;
    emptied boolean := false;
begin
    if not pg_try_advisory_xact_lock(hashtextextended('rt_city_cache.maintain', 0)) then
        return;
    end if;
    if pg_total_relation_size('rt_city_cache.entries') >= 1992294400 then
        truncate rt_city_cache.entries;
        emptied := true;
    else
        delete from rt_city_cache.entries e where e.cache_key in (
            select x.cache_key from rt_city_cache.entries x
            where x.stale_until <= clock_timestamp()
            order by x.stale_until limit batch
        );
        get diagnostics expired = row_count;
        select count(*), coalesce(sum(octet_length(e.payload)), 0) into kept, used
        from rt_city_cache.entries e;
        excess := used - least(greatest(payload_limit, 0), 1073741824);
        if excess > 0 then
            with oldest as (
                select x.cache_key, x.stored_at, octet_length(x.payload) as bytes
                from rt_city_cache.entries x
                order by x.stored_at, x.cache_key limit batch
            ), ranked as (
                select o.cache_key,
                    sum(o.bytes) over (order by o.stored_at, o.cache_key) - o.bytes as before
                from oldest o
            ), gone as (
                delete from rt_city_cache.entries e using ranked r
                where e.cache_key = r.cache_key and r.before < excess
                returning octet_length(e.payload) as bytes
            )
            select count(*), coalesce(sum(g.bytes), 0) into evicted, freed from gone g;
        end if;
    end if;
    return query select expired + evicted, kept - evicted, used - freed,
        pg_total_relation_size('rt_city_cache.entries'), emptied;
end;
$$;

-- Used when a source's terms stop allowing stored copies.
create function rt_city_cache.purge_source(source text)
returns bigint language plpgsql security definer set search_path = pg_catalog as $$
declare removed bigint;
begin
    delete from rt_city_cache.entries e where e.source_id = source;
    get diagnostics removed = row_count;
    return removed;
end;
$$;

alter schema rt_city_cache owner to renttruth_city_cache_owner;
alter table rt_city_cache.entries owner to renttruth_city_cache_owner;
alter function rt_city_cache.fetch(text) owner to renttruth_city_cache_owner;
alter function rt_city_cache.store(text, text, text, timestamptz, timestamptz) owner to renttruth_city_cache_owner;
alter function rt_city_cache.maintain(bigint) owner to renttruth_city_cache_owner;
alter function rt_city_cache.purge_source(text) owner to renttruth_city_cache_owner;

revoke all on all functions in schema rt_city_cache from public;
grant usage on schema rt_city_cache to renttruth_city_cache;
grant execute on function
    rt_city_cache.fetch(text),
    rt_city_cache.store(text, text, text, timestamptz, timestamptz),
    rt_city_cache.maintain(bigint)
to renttruth_city_cache;

commit;
