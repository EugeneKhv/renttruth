begin;

-- Draft storage is private. NULL means unanswered and zero is an explicit skip.
-- Only submitted revisions enter the existing moderation workflow.
create table rt_reviews.drafts (
    claim_id uuid primary key references rt_residency.claims(id) on delete cascade,
    version uuid not null default gen_random_uuid(),
    body text not null check (char_length(body) <= 10000),
    scores smallint[] not null check (
        array_ndims(scores) = 1 and array_lower(scores, 1) = 1 and cardinality(scores) = 16
        and coalesce(0 <= all(scores), true) and coalesce(5 >= all(scores), true)
    ),
    step smallint not null check (step between 0 and 3),
    updated_at timestamptz not null default clock_timestamp()
);

create function rt_reviews.editor_claim(session_id text, target_bin text) returns uuid
language plpgsql security definer set search_path = pg_catalog as $$
declare
    author text := rt_reviews.actor(session_id, false);
    target uuid;
begin
    select c.id into target from rt_residency.claims c
    join public.building_identifiers b on b.building_id = c.building_id
    join public.catalog_public_building_profiles p on p.bin = b.identifier_value
    where c.account_id = author and c.status = 'verified'
      and (c.moved_out_on is null or c.moved_out_on + interval '24 months' >= (now() at time zone 'America/New_York')::date)
      and b.identifier_type = 'bin' and b.verified_at is not null and p.bin = target_bin
    for update of c;
    return target;
end;
$$;

create function rt_reviews.review_editor(session_id text, target_bin text) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare
    target uuid := rt_reviews.editor_claim(session_id, target_bin);
    draft rt_reviews.drafts%rowtype;
    latest uuid;
begin
    if target is null then return null; end if;
    select * into draft from rt_reviews.drafts where claim_id = target;
    select v.id into latest from rt_reviews.reviews r join rt_reviews.revisions v on v.review_id = r.id
        where r.claim_id = target and v.submitted_at is not null order by v.revision_number desc limit 1;
    if draft.claim_id is not null then
        return jsonb_build_object('version', draft.version, 'body', draft.body, 'scores', draft.scores,
                                  'step', draft.step, 'previous', latest is not null);
    end if;
    if latest is null then
        return jsonb_build_object('version', null, 'body', '', 'scores', array_fill(null::smallint, array[16]),
                                  'step', 0, 'previous', false);
    end if;
    return (
        select jsonb_build_object(
            'version', null, 'body', v.body, 'scores', (
                select array_agg(coalesce(s.score, 0) order by s.indicator_id)
                from rt_reviews.revision_scores s where s.revision_id = latest
            ), 'step', 0, 'previous', true
        ) from rt_reviews.revisions v where v.id = latest
    );
end;
$$;

create function rt_reviews.save_draft(session_id text, target_bin text, expected_version uuid,
    content text, values_by_indicator smallint[], current_step smallint) returns uuid
language plpgsql security definer set search_path = pg_catalog as $$
declare
    target uuid := rt_reviews.editor_claim(session_id, target_bin);
    stored_version uuid;
    next_version uuid;
begin
    if target is null then raise exception 'Review eligibility required' using errcode = '42501'; end if;
    select version into stored_version from rt_reviews.drafts where claim_id = target;
    if stored_version is distinct from expected_version then
        raise exception 'Draft has changed' using errcode = 'RT010';
    end if;
    insert into rt_reviews.drafts(claim_id, body, scores, step) values (target, content, values_by_indicator, current_step)
    on conflict (claim_id) do update set version = gen_random_uuid(), body = excluded.body,
        scores = excluded.scores, step = excluded.step, updated_at = clock_timestamp()
    returning version into next_version;
    return next_version;
end;
$$;

create function rt_reviews.submit_draft(session_id text, target_bin text, expected_version uuid) returns uuid
language plpgsql security definer set search_path = pg_catalog as $$
declare
    target uuid := rt_reviews.editor_claim(session_id, target_bin);
    draft rt_reviews.drafts%rowtype;
    revision uuid;
begin
    if target is null then raise exception 'Review eligibility required' using errcode = '42501'; end if;
    select * into draft from rt_reviews.drafts where claim_id = target;
    if not found or expected_version is distinct from draft.version then
        raise exception 'Draft has changed' using errcode = 'RT010';
    end if;
    if draft.body !~ '[^[:space:]]' then
        raise exception 'Written review required' using errcode = '23514';
    end if;
    revision := rt_reviews.submit_revision(session_id, target, btrim(draft.body),
        array(select nullif(value, 0)::smallint from unnest(draft.scores) with ordinality as s(value, position) order by position));
    delete from rt_reviews.drafts where claim_id = target;
    return revision;
end;
$$;

create function rt_reviews.my_drafts(session_id text) returns table(bin text)
language sql security definer set search_path = pg_catalog as $$
    select p.bin from rt_reviews.drafts d join rt_residency.claims c on c.id = d.claim_id
    join public.building_identifiers b on b.building_id = c.building_id and b.identifier_type = 'bin' and b.verified_at is not null
    join public.catalog_public_building_profiles p on p.bin = b.identifier_value
    where c.account_id = rt_reviews.actor($1, false)
    order by d.updated_at desc
$$;

-- Grant access to the editor functions while draft rows remain private.
revoke all on function rt_reviews.editor_claim(text,text), rt_reviews.review_editor(text,text),
    rt_reviews.save_draft(text,text,uuid,text,smallint[],smallint), rt_reviews.submit_draft(text,text,uuid),
    rt_reviews.my_drafts(text) from public;
grant execute on function rt_reviews.review_editor(text,text), rt_reviews.save_draft(text,text,uuid,text,smallint[],smallint),
    rt_reviews.submit_draft(text,text,uuid), rt_reviews.my_drafts(text) to renttruth_review_runtime;

commit;
