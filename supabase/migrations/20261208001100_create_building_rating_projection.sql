begin;

create role renttruth_rating_reader nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;

-- The admission key enforces one vote per building and independence group.
-- All aggregates read the same current publications in one statement snapshot.
create function rt_reviews.rating_snapshot(target_building uuid)
returns table(indicator_id smallint, response_count bigint, score numeric)
language sql stable
as $$
    with scores as materialized (
        select i.review_id, i.indicator_id, i.score
        from rt_reviews.rating_inputs i
        where i.building_id = target_building
    ), eligible as materialized (
        -- 720720 is divisible by every possible number of answers (5 through 16).
        -- Store each review mean in exact integer units until the final division.
        select review_id, sum(scores.score) * (720720 / count(*)) as mean_units
        from scores group by review_id having count(*) >= 5
    )
    select null::smallint, count(*), sum(mean_units) / (720720::numeric * nullif(count(*), 0)) from eligible
    union all
    select i.id, count(s.score), avg(s.score::numeric)
    from rt_reviews.indicators i
    left join (scores s join eligible e using (review_id)) on s.indicator_id = i.id
    group by i.id;
$$;

create function rt_reviews.rating_band(responses bigint) returns text
language sql immutable strict
as $$
    select case
        when responses < 5 then null
        when responses < 10 then '5-9'
        when responses < 25 then '10-24'
        when responses < 50 then '25-49'
        when responses < 100 then '50-99'
        else '100+'
    end;
$$;

create function rt_reviews.public_building_rating(target_bin text) returns jsonb
language sql stable security definer set search_path = pg_catalog
as $$
    select (
        select jsonb_build_object(
            'overall', jsonb_agg(projected.value) filter (where s.indicator_id is null) -> 0,
            'categories', jsonb_object_agg(i.code, projected.value) filter (where i.code is not null)
        )
        from rt_reviews.rating_snapshot(b.building_id) s
        left join rt_reviews.indicators i on i.id = s.indicator_id
        cross join lateral (
            select case when s.response_count >= 5 then jsonb_build_object(
                'score', round(s.score, 1),
                'responseRange', rt_reviews.rating_band(s.response_count)
            ) end as value
        ) projected
    )
    from public.catalog_public_building_profiles p
    join public.building_identifiers b on b.identifier_type = 'bin' and b.identifier_value = p.bin
    where p.bin = target_bin;
$$;

revoke all on function rt_reviews.rating_snapshot(uuid), rt_reviews.rating_band(bigint),
    rt_reviews.public_building_rating(text) from public;
grant usage on schema rt_reviews to renttruth_rating_reader;
grant execute on function rt_reviews.public_building_rating(text) to renttruth_rating_reader;

commit;
