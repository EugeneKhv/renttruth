begin;

create schema rt_residency;
create schema rt_reviews;
revoke all on schema rt_residency, rt_reviews from public;

create role renttruth_review_runtime nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
create role renttruth_review_moderator nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
create role renttruth_residency_verifier nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;

create table rt_residency.claims (
    id uuid primary key default gen_random_uuid(),
    account_id text not null references rt_auth."user"(id) on delete cascade,
    building_id uuid not null references public.buildings(id) on delete restrict,
    status text not null default 'pending' check (status in ('pending','verified','suspended','revoked')),
    moved_out_on date,
    unique (account_id, building_id),
    unique (id, account_id, building_id)
);
create index residency_building_idx on rt_residency.claims(building_id);

create table rt_residency.cases (
    id uuid primary key default gen_random_uuid(),
    claim_id uuid not null references rt_residency.claims(id) on delete cascade,
    kind text not null check (kind in ('initial','recheck','appeal')),
    opened_at timestamptz not null default now(),
    closed_at timestamptz,
    check (closed_at >= opened_at)
);
create unique index residency_open_case_idx on rt_residency.cases(claim_id) where closed_at is null;
alter table rt_access.residency_assignments add constraint residency_assignment_case_fk
    foreign key (case_id) references rt_residency.cases(id) on delete cascade;
create index residency_assignment_case_idx on rt_access.residency_assignments(case_id);
create table rt_residency.case_decisions (
    case_id uuid primary key references rt_residency.cases(id) on delete cascade,
    verifier_id text references rt_auth."user"(id) on delete set null,
    outcome text not null check (outcome in ('verified','suspended','revoked')),
    reason_code text not null check (reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
    decided_at timestamptz not null default now()
);

create table rt_reviews.reviews (
    id uuid primary key default gen_random_uuid(),
    public_id uuid not null unique default gen_random_uuid(),
    author_id text not null,
    building_id uuid not null,
    claim_id uuid not null,
    unique (author_id, building_id),
    unique (id, building_id),
    foreign key (claim_id, author_id, building_id)
        references rt_residency.claims(id, account_id, building_id) on delete cascade
);
create index review_claim_idx on rt_reviews.reviews(claim_id);
create index review_building_idx on rt_reviews.reviews(building_id);

create table rt_reviews.indicators (
    id smallint primary key check (id between 1 and 16),
    code text not null unique
);
insert into rt_reviews.indicators values
    (1,'sound_insulation'), (2,'neighbor_noise'), (3,'street_noise'), (4,'unit_finish'),
    (5,'heating'), (6,'water_supply'), (7,'ventilation'), (8,'pests'),
    (9,'elevator_reliability'), (10,'common_area_cleanliness'), (11,'trash_collection'),
    (12,'safety'), (13,'building_maintenance'), (14,'management_treatment'),
    (15,'complaint_response'), (16,'parking');

create table rt_reviews.revisions (
    id uuid primary key default gen_random_uuid(),
    review_id uuid not null references rt_reviews.reviews(id) on delete cascade,
    revision_number integer not null check (revision_number > 0),
    scale_version smallint not null default 1 check (scale_version = 1),
    body text not null check (length(btrim(body)) between 1 and 10000),
    submitted_at timestamptz,
    unique (review_id, revision_number),
    unique (id, review_id)
);
create index submitted_revision_queue_idx on rt_reviews.revisions(submitted_at, id) where submitted_at is not null;
create table rt_reviews.revision_scores (
    revision_id uuid not null references rt_reviews.revisions(id) on delete cascade,
    indicator_id smallint not null references rt_reviews.indicators(id),
    score smallint check (score between 1 and 5),
    primary key (revision_id, indicator_id)
);

create function rt_reviews.guard_revision() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
    if tg_op = 'DELETE' then
        if old.submitted_at is not null and exists (select 1 from rt_reviews.reviews where id = old.review_id) then
            raise exception 'Submitted revision is immutable' using errcode = '55000';
        end if;
        return old;
    end if;
    if tg_op = 'UPDATE' and old.submitted_at is not null then
        raise exception 'Submitted revision is immutable' using errcode = '55000';
    end if;
    if new.submitted_at is not null and
        (select count(*) from rt_reviews.revision_scores where revision_id = new.id) <> 16 then
        raise exception 'Submission requires all sixteen responses, including skips' using errcode = '23514';
    end if;
    return new;
end;
$$;
create trigger guard_revision before insert or update or delete on rt_reviews.revisions
    for each row execute function rt_reviews.guard_revision();

create function rt_reviews.guard_revision_score() returns trigger
language plpgsql set search_path = pg_catalog as $$
declare
    revision uuid;
    submitted timestamptz;
begin
    if tg_op = 'UPDATE' and new.revision_id <> old.revision_id then
        raise exception 'Changing the parent revision is forbidden' using errcode = '55000';
    end if;
    if tg_op = 'DELETE' then revision := old.revision_id; else revision := new.revision_id; end if;
    select submitted_at into submitted from rt_reviews.revisions where id = revision for update;
    if submitted is not null then
        raise exception 'Submitted scores are immutable' using errcode = '55000';
    end if;
    if tg_op = 'DELETE' then return old; end if;
    return new;
end;
$$;
create trigger guard_revision_score before insert or update or delete on rt_reviews.revision_scores
    for each row execute function rt_reviews.guard_revision_score();

create table rt_reviews.moderation_decisions (
    id uuid primary key default gen_random_uuid(),
    review_id uuid not null,
    revision_id uuid not null,
    moderator_id text references rt_auth."user"(id) on delete set null,
    outcome text not null check (outcome in ('approved','changes_requested','rejected')),
    reason_code text not null check (reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
    decided_at timestamptz not null default now(),
    foreign key (revision_id, review_id) references rt_reviews.revisions(id, review_id) on delete cascade,
    unique (revision_id),
    unique (id, revision_id, review_id, outcome)
);
create function rt_reviews.guard_moderation_decision() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
    if tg_op = 'UPDATE' then
        -- Account erasure may remove the staff identifier from another author's decision.
        if new.moderator_id is null and
            (new.id, new.review_id, new.revision_id, new.outcome, new.reason_code, new.decided_at)
                is not distinct from
            (old.id, old.review_id, old.revision_id, old.outcome, old.reason_code, old.decided_at) then
            return new;
        end if;
        raise exception 'Moderation decision is immutable' using errcode = '55000';
    end if;
    perform 1 from rt_reviews.revisions
        where id = new.revision_id and review_id = new.review_id and submitted_at is not null for share;
    if not found then
        raise exception 'Moderation requires a submitted revision' using errcode = '23514';
    end if;
    return new;
end;
$$;
create trigger guard_moderation_decision before insert or update on rt_reviews.moderation_decisions
    for each row execute function rt_reviews.guard_moderation_decision();

create table rt_reviews.publications (
    review_id uuid primary key references rt_reviews.reviews(id) on delete cascade,
    revision_id uuid not null,
    decision_id uuid not null,
    outcome text generated always as ('approved'::text) stored,
    published_at timestamptz not null default now(),
    show_month boolean not null,
    foreign key (decision_id, revision_id, review_id, outcome)
        references rt_reviews.moderation_decisions(id, revision_id, review_id, outcome) on delete cascade
);

create table rt_reviews.independence_groups (
    id uuid primary key default gen_random_uuid(),
    building_id uuid not null references public.buildings(id) on delete restrict,
    unique (id, building_id)
);
create index independence_building_idx on rt_reviews.independence_groups(building_id);
create table rt_reviews.independence_members (
    review_id uuid primary key,
    building_id uuid not null,
    group_id uuid not null,
    foreign key (review_id, building_id) references rt_reviews.reviews(id, building_id) on delete cascade,
    foreign key (group_id, building_id) references rt_reviews.independence_groups(id, building_id) on delete cascade,
    unique (review_id, building_id, group_id)
);
create index independence_members_group_idx on rt_reviews.independence_members(group_id);
create table rt_reviews.rating_admissions (
    review_id uuid primary key references rt_reviews.publications(review_id) on delete cascade,
    building_id uuid not null,
    group_id uuid not null,
    foreign key (review_id, building_id, group_id)
        references rt_reviews.independence_members(review_id, building_id, group_id) on delete cascade,
    unique (building_id, group_id)
);

create function rt_reviews.guard_publication() returns trigger
language plpgsql set search_path = pg_catalog as $$
declare
    claim_status text;
begin
    select c.status into claim_status from rt_residency.claims c
        join rt_reviews.reviews r on r.claim_id = c.id
        where r.id = new.review_id for update of c;
    if claim_status is distinct from 'verified' then
        raise exception 'Publication requires verified residency' using errcode = '23514';
    end if;
    if not exists (select 1 from rt_reviews.revisions where id = new.revision_id and submitted_at is not null) then
        raise exception 'Publication requires a submitted revision' using errcode = '23514';
    end if;
    -- Independence belongs to the logical review. An edit can lose numeric eligibility.
    if tg_op = 'UPDATE' and new.revision_id <> old.revision_id and
        (select count(score) from rt_reviews.revision_scores where revision_id = new.revision_id) < 5 then
        delete from rt_reviews.rating_admissions where review_id = old.review_id;
    end if;
    return new;
end;
$$;
create trigger guard_publication before insert or update on rt_reviews.publications
    for each row execute function rt_reviews.guard_publication();

create function rt_reviews.guard_admission() returns trigger
language plpgsql set search_path = pg_catalog as $$
declare
    revision uuid;
begin
    select revision_id into revision from rt_reviews.publications where review_id = new.review_id for update;
    if (select count(score) from rt_reviews.revision_scores where revision_id = revision) < 5 then
        raise exception 'Rating admission requires five numeric scores' using errcode = '23514';
    end if;
    return new;
end;
$$;
create trigger guard_admission before insert or update on rt_reviews.rating_admissions
    for each row execute function rt_reviews.guard_admission();

create function rt_residency.withdraw_publications() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
    delete from rt_reviews.publications p using rt_reviews.reviews r
    where p.review_id = r.id and r.claim_id = new.id;
    return new;
end;
$$;
create trigger withdraw_residency_publications after update of status on rt_residency.claims
    for each row when (old.status = 'verified' and new.status <> 'verified')
    execute function rt_residency.withdraw_publications();

-- Private calculation view. The future public projection must also gate by the catalog.
create view rt_reviews.rating_inputs as
select r.building_id, r.id as review_id, s.indicator_id, s.score
from rt_reviews.rating_admissions a
join rt_reviews.reviews r on r.id = a.review_id
join rt_residency.claims c on c.id = r.claim_id and c.status = 'verified'
join rt_access.principals actor on actor.user_id = r.author_id and actor.status = 'active'
join rt_reviews.publications p on p.review_id = a.review_id
join rt_reviews.revision_scores s on s.revision_id = p.revision_id
where s.score is not null;

create view rt_reviews.building_ratings as
select building_id, count(*) as response_count, avg(review_mean) as score
from (
    select building_id, review_id, avg(score::numeric) as review_mean
    from rt_reviews.rating_inputs group by building_id, review_id
) per_review
group by building_id having count(*) >= 5;

create view rt_reviews.indicator_ratings as
select building_id, indicator_id, count(*) as response_count, avg(score::numeric) as score
from rt_reviews.rating_inputs group by building_id, indicator_id having count(*) >= 5;

-- Offline recovery deliberately requires renewed decisions before restoring editorial visibility.
alter function rt_access.replay_recovery(jsonb, timestamptz) rename to replay_auth_recovery;
create function rt_access.replay_recovery(events jsonb, snapshot_at timestamptz) returns void
language plpgsql security definer set search_path = pg_catalog as $$
begin
    perform rt_access.replay_auth_recovery(events, snapshot_at);
    delete from rt_reviews.publications;
    update rt_residency.claims set status = 'suspended' where status = 'verified';
end;
$$;
revoke all on function rt_access.replay_recovery(jsonb, timestamptz) from public;

create function rt_reviews.actor(session_id text, staff_required boolean) returns text
language sql security definer set search_path = pg_catalog as $$
    select p.user_id from rt_access.principals p
    join rt_auth."user" u on u.id = p.user_id
    join rt_auth.session s on s."userId" = p.user_id
    left join rt_access.session_assurance a on a.session_id = s.id
    where s.id = $1 and s."expiresAt" > clock_timestamp()
      and p.status = 'active' and u."emailVerified"
      and (not coalesce(u."twoFactorEnabled", false) or a.method is not null)
      and (not $2 and p.role = 'user' or
        p.role in ('moderator', 'admin') and coalesce(u."twoFactorEnabled", false)
        and a.method = 'totp' and s."createdAt" > clock_timestamp() - interval '8 hours')
    for share of p, u, s
$$;

create function rt_residency.open_claim(session_id text, building uuid) returns uuid
language plpgsql security definer set search_path = pg_catalog as $$
declare
    author text := rt_reviews.actor(session_id, false);
    claim uuid;
    opened uuid;
begin
    if author is null then raise exception 'Invalid author session' using errcode = '42501'; end if;
    if not exists (
        select 1 from public.building_identifiers b join public.catalog_public_building_profiles p
          on p.bin = b.identifier_value where b.building_id = building and b.identifier_type = 'bin'
    ) then raise exception 'Building unavailable' using errcode = '22023'; end if;
    insert into rt_residency.claims(account_id, building_id) values (author, building) returning id into claim;
    insert into rt_residency.cases(claim_id, kind) values (claim, 'initial') returning id into opened;
    return opened;
end;
$$;

create function rt_residency.decide_case(session_id text, target_case uuid, result text, reason text, departure date)
returns void language plpgsql security definer set search_path = pg_catalog as $$
declare
    verifier text := rt_reviews.actor(session_id, true);
    claim uuid;
begin
    perform 1 from rt_access.residency_assignments
    where case_id = target_case and user_id = verifier for share;
    if not found then raise exception 'Case not assigned' using errcode = '42501'; end if;
    select c.claim_id into claim from rt_residency.cases c join rt_residency.claims r on r.id = c.claim_id
        where c.id = target_case and c.closed_at is null and r.account_id <> verifier for update of c, r;
    if not found then raise exception 'Case unavailable' using errcode = '22023'; end if;
    if departure > (now() at time zone 'America/New_York')::date then
        raise exception 'Departure cannot be in the future' using errcode = '22023';
    end if;
    insert into rt_residency.case_decisions(case_id, verifier_id, outcome, reason_code)
    values (target_case, verifier, result, reason);
    update rt_residency.cases set closed_at = clock_timestamp() where id = target_case;
    update rt_residency.claims set status = result, moved_out_on = departure where id = claim;
end;
$$;

create function rt_reviews.submit_revision(session_id text, target_claim uuid, content text, scores smallint[])
returns uuid language plpgsql security definer set search_path = pg_catalog as $$
declare
    author text := rt_reviews.actor(session_id, false);
    building uuid;
    review uuid;
    revision uuid;
begin
    if author is null then raise exception 'Invalid author session' using errcode = '42501'; end if;
    if cardinality(scores) is distinct from 16 or array_ndims(scores) is distinct from 1 then
        raise exception 'Sixteen indicator responses required' using errcode = '22023';
    end if;
    select building_id into building from rt_residency.claims
    where id = target_claim and account_id = author and status = 'verified'
      and (moved_out_on is null or moved_out_on + interval '24 months' >= (now() at time zone 'America/New_York')::date)
    for update;
    if not found then raise exception 'Current submission eligibility required' using errcode = '42501'; end if;
    insert into rt_reviews.reviews(author_id, building_id, claim_id) values (author, building, target_claim)
        on conflict (author_id, building_id) do nothing;
    select id into review from rt_reviews.reviews where author_id = author and building_id = building;
    insert into rt_reviews.revisions(review_id, revision_number, body)
        select review, coalesce(max(revision_number), 0) + 1, content from rt_reviews.revisions where review_id = review
        returning id into revision;
    insert into rt_reviews.revision_scores(revision_id, indicator_id, score)
        select revision, position::smallint, value from unnest(scores) with ordinality as s(value, position);
    update rt_reviews.revisions set submitted_at = clock_timestamp() where id = revision;
    return revision;
end;
$$;

create function rt_reviews.decide_revision(session_id text, target_revision uuid, result text, reason text, display_month boolean)
returns void language plpgsql security definer set search_path = pg_catalog as $$
declare
    moderator text := rt_reviews.actor(session_id, true);
    review uuid;
    decision uuid;
begin
    if not exists (select 1 from rt_access.principals p join rt_access.role_permissions rp using (role)
        where p.user_id = moderator and rp.permission = 'moderation.queue') then
        raise exception 'Moderation permission required' using errcode = '42501';
    end if;
    select v.review_id into review from rt_reviews.revisions v join rt_reviews.reviews r on r.id = v.review_id
        join rt_residency.claims c on c.id = r.claim_id
        where v.id = target_revision and v.submitted_at is not null and r.author_id <> moderator for update of c;
    if not found then raise exception 'Revision unavailable' using errcode = '22023'; end if;
    insert into rt_reviews.moderation_decisions(review_id, revision_id, moderator_id, outcome, reason_code)
        values (review, target_revision, moderator, result, reason) returning id into decision;
    if result = 'approved' then
        if exists (select 1 from rt_reviews.publications p join rt_reviews.revisions old on old.id = p.revision_id
            join rt_reviews.revisions candidate on candidate.id = target_revision
            where p.review_id = review and old.revision_number > candidate.revision_number) then
            raise exception 'Cannot replace publication with an older revision' using errcode = '22023';
        end if;
        insert into rt_reviews.publications(review_id, revision_id, decision_id, show_month)
            values (review, target_revision, decision, display_month)
            on conflict (review_id) do update set revision_id = excluded.revision_id,
                decision_id = excluded.decision_id, show_month = excluded.show_month;
    end if;
end;
$$;

-- Operational roles receive only their own schema entry points.
grant usage on schema rt_reviews to renttruth_review_runtime, renttruth_review_moderator;
grant usage on schema rt_residency to renttruth_residency_verifier;
revoke all on all functions in schema rt_residency, rt_reviews from public;
grant usage on schema rt_residency to renttruth_review_runtime;
grant execute on function rt_residency.open_claim(text, uuid), rt_reviews.submit_revision(text, uuid, text, smallint[])
    to renttruth_review_runtime;
grant execute on function rt_residency.decide_case(text, uuid, text, text, date) to renttruth_residency_verifier;
grant execute on function rt_reviews.decide_revision(text, uuid, text, text, boolean) to renttruth_review_moderator;

commit;
