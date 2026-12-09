begin;

create function rt_reviews.public_building_feedback(target_bin text, page_number integer) returns jsonb
language sql stable security definer set search_path = pg_catalog
as $$
    with rating as materialized (
        select rt_reviews.public_building_rating(target_bin) as value
        where page_number between 1 and 10000
    ), visible as (
        select p.review_id, p.published_at, v.body, p.show_month,
            date_trunc('month', p.published_at at time zone 'America/New_York') as month,
            a.review_id is not null as admitted
        from rating
        join public.building_identifiers b on b.identifier_type = 'bin' and b.identifier_value = target_bin
        join rt_reviews.reviews r on r.building_id = b.building_id
        join rt_reviews.publications p on p.review_id = r.id
        join rt_reviews.revisions v on v.id = p.revision_id and v.submitted_at is not null
        join rt_residency.claims c on c.id = r.claim_id and c.status = 'verified'
        join rt_access.principals actor on actor.user_id = r.author_id and actor.status = 'active'
        left join rt_reviews.rating_admissions a on a.review_id = r.id
        where rating.value is not null
            -- A final check for common contact and unit patterns complements editorial review.
            and v.body !~* $pattern$[[:alnum:]._%+\-]+@[[:alnum:].\-]+\.[[:alpha:]]{2,}|\m(apt\.?|apartment|unit|suite)[[:space:]]*#?[[:space:]]*[0-9]+[[:alpha:]]?\M|\m[0-9]{3}[[:space:].\-)]*[0-9]{3}[[:space:].\-]*[0-9]{4}\M$pattern$
            and v.body !~ $pattern$\m[0-9]{4}-[0-9]{2}-[0-9]{2}\M|\m[0-9]{1,2}/[0-9]{1,2}/[0-9]{2,4}\M$pattern$
    ), page as (
        select body, published_at, review_id,
            case when show_month and count(*) filter (where show_month and admitted) over (partition by month) >= 5
                then to_char(month, 'YYYY-MM') end as publication_month
        from visible
        order by published_at desc, review_id desc
        limit 11 offset (greatest(page_number, 1)::bigint - 1) * 10
    ), numbered as (
        select *, row_number() over (order by published_at desc, review_id desc) as position
        from page
    )
    select jsonb_build_object(
        'overall', value -> 'overall',
        'categories', (select jsonb_agg(value -> 'categories' -> i.code order by i.id) from rt_reviews.indicators i),
        'reviews', coalesce((select jsonb_agg(jsonb_build_object(
            'text', body, 'publicationMonth', publication_month
        ) order by position) from numbered where position <= 10), '[]'::jsonb),
        'hasNext', page_number < 10000 and exists(select 1 from numbered where position = 11)
    )
    from rating where value is not null;
$$;

revoke all on function rt_reviews.public_building_feedback(text, integer) from public;
grant execute on function rt_reviews.public_building_feedback(text, integer) to renttruth_rating_reader;

commit;
