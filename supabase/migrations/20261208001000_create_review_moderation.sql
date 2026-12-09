begin;

create table rt_reviews.publication_actions (
    id uuid primary key default gen_random_uuid(),
    review_id uuid not null,
    revision_id uuid not null,
    cutoff_number integer not null check (cutoff_number > 0),
    actor_id text references rt_auth."user"(id) on delete set null,
    action text not null check (action in ('suspended','withdrawn')),
    reason_code text not null,
    decided_at timestamptz not null default clock_timestamp(),
    foreign key (revision_id, review_id) references rt_reviews.revisions(id, review_id) on delete cascade
);
create index review_publication_actions_idx on rt_reviews.publication_actions(review_id, cutoff_number desc);
create index review_publication_actions_actor_idx on rt_reviews.publication_actions(actor_id);
create index review_submitted_order_idx on rt_reviews.revisions(submitted_at desc, id desc) where submitted_at is not null;

create function rt_reviews.moderator(session_id text) returns text
language plpgsql security definer set search_path = pg_catalog as $$
declare
    staff text := rt_reviews.actor(session_id, true);
begin
    if not exists (select from rt_access.principals p join rt_access.role_permissions rp using (role)
        where p.user_id = staff and rp.permission = 'moderation.queue') then
        raise exception 'Moderation permission required' using errcode = '42501';
    end if;
    return staff;
end;
$$;

create function rt_reviews.moderate(session_id text, target uuid, action text, reason text, checked boolean, independent boolean)
returns void language plpgsql security definer set search_path = pg_catalog as $$
declare
    staff text := rt_reviews.moderator(session_id);
    subject record;
    cutoff integer;
    voting_group uuid;
begin
    if action is null or reason is null or action not in ('approved','changes_requested','rejected','suspended')
        or (action = 'approved' and (reason <> 'policy_checked' or checked is distinct from true))
        or (action <> 'approved' and reason not in ('privacy','threats','abuse','spam','conflict_of_interest','coordination')) then
        raise exception 'Choose an allowed decision and reason' using errcode = '22023';
    end if;
    -- All publication, withdrawal and residency changes serialize on the same claim.
    select v.review_id, v.revision_number, r.building_id into subject
    from rt_reviews.revisions v join rt_reviews.reviews r on r.id = v.review_id
    join rt_residency.claims c on c.id = r.claim_id
    where v.id = target and v.submitted_at is not null and r.author_id <> staff for update of c;
    if not found then raise exception 'Review unavailable' using errcode = '42501'; end if;

    if action = 'suspended' then
        delete from rt_reviews.publications where review_id = subject.review_id and revision_id = target;
        if not found then raise exception 'Publication changed' using errcode = 'RT011'; end if;
        select max(revision_number) into cutoff from rt_reviews.revisions
            where review_id = subject.review_id and submitted_at is not null;
        insert into rt_reviews.publication_actions(review_id,revision_id,cutoff_number,actor_id,action,reason_code)
            values(subject.review_id,target,cutoff,staff,action,reason);
        return;
    end if;
    if exists (select from rt_reviews.moderation_decisions where revision_id = target)
        or exists (select from rt_reviews.publication_actions a
                   where a.review_id = subject.review_id and a.cutoff_number >= subject.revision_number)
        or exists (select from rt_reviews.publications p join rt_reviews.revisions v on v.id=p.revision_id
                   where p.review_id=subject.review_id and v.revision_number > subject.revision_number) then
        raise exception 'Revision no longer actionable' using errcode = 'RT011';
    end if;

    perform rt_reviews.decide_revision(session_id, target, action, reason, false);
    if action <> 'approved' or independent is null then return; end if;
    if not independent then
        delete from rt_reviews.rating_admissions where review_id = subject.review_id;
        return;
    end if;
    if (select count(score) from rt_reviews.revision_scores where revision_id = target) < 5 then return; end if;
    select group_id into voting_group from rt_reviews.independence_members where review_id = subject.review_id;
    if voting_group is null then
        insert into rt_reviews.independence_groups(building_id) values(subject.building_id) returning id into voting_group;
        insert into rt_reviews.independence_members(review_id,building_id,group_id)
            values(subject.review_id,subject.building_id,voting_group);
    end if;
    insert into rt_reviews.rating_admissions(review_id,building_id,group_id)
        values(subject.review_id,subject.building_id,voting_group) on conflict do nothing;
end;
$$;

create function rt_reviews.withdraw_review(session_id text, target uuid, expected_revision uuid)
returns void language plpgsql security definer set search_path = pg_catalog as $$
declare
    author text := rt_reviews.actor(session_id, false);
    latest record;
    removed boolean;
begin
    perform 1 from rt_reviews.reviews r join rt_residency.claims c on c.id=r.claim_id
        where r.id=target and r.author_id=author for update of c;
    if not found then raise exception 'Review unavailable' using errcode = '42501'; end if;
    select id, revision_number into latest from rt_reviews.revisions
        where review_id=target and submitted_at is not null order by revision_number desc limit 1;
    if not found or latest.id is distinct from expected_revision then
        raise exception 'Review changed' using errcode = 'RT011';
    end if;
    delete from rt_reviews.publications where review_id=target;
    removed := found;
    if not removed and (exists (select from rt_reviews.moderation_decisions where revision_id=latest.id)
        or exists (select from rt_reviews.publication_actions where review_id=target and cutoff_number>=latest.revision_number)) then
        raise exception 'Review is already inactive' using errcode = 'RT011';
    end if;
    insert into rt_reviews.publication_actions(review_id,revision_id,cutoff_number,actor_id,action,reason_code)
        values(target,latest.id,latest.revision_number,author,'withdrawn','author_request');
end;
$$;

create function rt_reviews.my_reviews(session_id text) returns jsonb
language sql security definer set search_path = pg_catalog as $$
    with viewer as materialized (select rt_reviews.actor($1,false) as id)
    select coalesce(jsonb_agg(to_jsonb(item) order by item.submitted_at desc),'[]'::jsonb)
    from (
      select r.id, b.identifier_value as bin, v.id as revision_id, v.revision_number, v.submitted_at,
        p.revision_id is not null as published,
        case when a.action is not null then a.action when d.outcome is not null then d.outcome else 'pending' end as status,
        coalesce(a.reason_code,d.reason_code) as reason,
        p.revision_id is not null or (a.action is null and d.outcome is null) as can_withdraw
      from viewer join rt_reviews.reviews r on r.author_id=viewer.id
      join lateral (select id,revision_number,submitted_at from rt_reviews.revisions
        where review_id=r.id and submitted_at is not null order by revision_number desc limit 1) v on true
      left join public.building_identifiers b on b.building_id=r.building_id and b.identifier_type='bin'
      left join rt_reviews.publications p on p.review_id=r.id
      left join rt_reviews.moderation_decisions d on d.revision_id=v.id
      left join lateral (select action,reason_code from rt_reviews.publication_actions where review_id=r.id
        and cutoff_number>=v.revision_number order by decided_at desc,id desc limit 1) a on true
    ) item
$$;

create function rt_reviews.moderation_queue(session_id text, selection text, page_number integer) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare staff text := rt_reviews.moderator(session_id);
begin
    if selection is null or selection not in ('pending','published','decided') or page_number is null or page_number not between 1 and 1000 then
        raise exception 'Invalid moderation filter' using errcode = '22023';
    end if;
    return (
      select coalesce(jsonb_agg(to_jsonb(item) order by item.submitted_at desc,item.revision_id desc),'[]'::jsonb)
      from (
        select v.id as revision_id, r.id as review_id, v.revision_number, v.submitted_at, v.body,
          b.identifier_value as bin, address.value as address, (p.revision_id is not null) as published,
          case when a.action is not null then a.action when d.outcome is not null then d.outcome else 'pending' end as status,
          (select array_agg(s.score order by s.indicator_id) from rt_reviews.revision_scores s where s.revision_id=v.id) as scores,
          exists (select from rt_reviews.rating_admissions ra where ra.review_id=r.id and p.revision_id is not null) as rating_admitted
        from rt_reviews.revisions v join rt_reviews.reviews r on r.id=v.review_id
        join rt_residency.claims c on c.id=r.claim_id
        left join public.building_identifiers b on b.building_id=r.building_id and b.identifier_type='bin'
        left join lateral (select concat_ws(' ',house_number,street_name) as value from public.building_addresses
            where building_id=r.building_id order by is_primary desc,id limit 1) address on true
        left join rt_reviews.publications p on p.revision_id=v.id
        left join rt_reviews.moderation_decisions d on d.revision_id=v.id
        left join lateral (select action from rt_reviews.publication_actions where review_id=r.id
            and cutoff_number>=v.revision_number order by decided_at desc,id desc limit 1) a on true
        where v.submitted_at is not null and r.author_id<>staff and (
          selection='pending' and d.id is null and a.action is null and c.status='verified'
            and not exists (select from rt_reviews.publications newer join rt_reviews.revisions n on n.id=newer.revision_id
                           where newer.review_id=r.id and n.revision_number>v.revision_number)
          or selection='published' and p.revision_id is not null
          or selection='decided' and (d.id is not null or a.action is not null)
        )
        order by v.submitted_at desc,v.id desc limit 21 offset ((page_number-1)*20)
      ) item
    );
end;
$$;

create function rt_reviews.moderation_history(session_id text, target uuid) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare staff text := rt_reviews.moderator(session_id);
begin
    if not exists (select from rt_reviews.reviews where id=target and author_id<>staff) then
        raise exception 'Review unavailable' using errcode = '42501';
    end if;
    return (
      select coalesce(jsonb_agg(to_jsonb(item) order by item.decided_at desc,item.event_id desc),'[]'::jsonb)
      from (
        select d.id as event_id, d.outcome as action, d.reason_code, d.decided_at, d.moderator_id as staff_id,v.revision_number
        from rt_reviews.moderation_decisions d join rt_reviews.revisions v on v.id=d.revision_id where d.review_id=target
        union all
        select a.id,a.action,a.reason_code,a.decided_at,case when a.action='suspended' then a.actor_id end,v.revision_number
        from rt_reviews.publication_actions a join rt_reviews.revisions v on v.id=a.revision_id where a.review_id=target
      ) item
    );
end;
$$;

-- Internal predicate for a later appeal workflow. It grants no access to cases or evidence.
create function rt_reviews.can_review_appeal(session_id text, target uuid) returns boolean
language plpgsql security definer set search_path = pg_catalog as $$
declare staff text := rt_reviews.moderator(session_id);
begin
    return exists (select from rt_reviews.reviews r where r.id=target and r.author_id<>staff)
        and not exists (select from rt_reviews.moderation_decisions d where d.review_id=target and d.moderator_id=staff)
        and not exists (select from rt_reviews.publication_actions a where a.review_id=target and a.actor_id=staff);
end;
$$;

revoke execute on function rt_reviews.decide_revision(text,uuid,text,text,boolean) from renttruth_review_moderator;
revoke all on function rt_reviews.moderator(text),rt_reviews.moderate(text,uuid,text,text,boolean,boolean),
    rt_reviews.withdraw_review(text,uuid,uuid),rt_reviews.my_reviews(text),
    rt_reviews.moderation_queue(text,text,integer),rt_reviews.moderation_history(text,uuid),
    rt_reviews.can_review_appeal(text,uuid) from public;
grant execute on function rt_reviews.my_reviews(text),rt_reviews.withdraw_review(text,uuid,uuid) to renttruth_review_runtime;
grant execute on function rt_reviews.moderation_queue(text,text,integer),rt_reviews.moderation_history(text,uuid),
    rt_reviews.moderate(text,uuid,text,text,boolean,boolean),rt_reviews.can_review_appeal(text,uuid) to renttruth_review_moderator;
commit;
