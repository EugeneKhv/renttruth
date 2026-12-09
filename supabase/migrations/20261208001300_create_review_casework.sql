begin;

alter table rt_reviews.revisions add column report_token uuid not null default gen_random_uuid() unique;

create table rt_reviews.management_authority (
    id uuid primary key default gen_random_uuid(),
    account_id text not null references rt_auth."user"(id) on delete cascade,
    building_id uuid not null references public.buildings(id),
    organization text not null check (char_length(organization) between 2 and 120),
    status text not null default 'pending' check (status in ('pending','verified','suspended','revoked')),
    unique (account_id, building_id),
    unique (id, building_id)
);
create table rt_reviews.authority_events (
    id uuid primary key default gen_random_uuid(),
    authority_id uuid not null references rt_reviews.management_authority(id) on delete cascade,
    employee text references rt_auth."user"(id) on delete set null,
    outcome text not null,
    decided_at timestamptz not null default clock_timestamp()
);
create table rt_reviews.management_responses (
    review_id uuid primary key,
    building_id uuid not null,
    foreign key (review_id, building_id) references rt_reviews.reviews(id, building_id) on delete cascade,
    unique (review_id, building_id)
);
create table rt_reviews.response_revisions (
    id uuid primary key default gen_random_uuid(),
    report_token uuid not null default gen_random_uuid() unique,
    review_id uuid not null,
    building_id uuid not null,
    authority_id uuid not null,
    review_revision uuid not null,
    body text not null check (char_length(body) between 1 and 3000),
    submitted_at timestamptz not null default clock_timestamp(),
    foreign key (review_id, building_id) references rt_reviews.management_responses(review_id, building_id) on delete cascade,
    foreign key (authority_id, building_id) references rt_reviews.management_authority(id, building_id) on delete cascade,
    foreign key (review_revision, review_id) references rt_reviews.revisions(id, review_id) on delete cascade,
    unique (id, review_id)
);
create index response_revisions_review_idx on rt_reviews.response_revisions(review_id, submitted_at desc);
create index response_revisions_authority_idx on rt_reviews.response_revisions(authority_id);
create function rt_reviews.keep_response_revision() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
    raise exception 'Submitted response is immutable' using errcode='55000';
end;
$$;
create trigger keep_response_revision before update on rt_reviews.response_revisions
    for each row execute function rt_reviews.keep_response_revision();
create table rt_reviews.response_decisions (
    revision_id uuid primary key references rt_reviews.response_revisions(id) on delete cascade,
    employee text references rt_auth."user"(id) on delete set null,
    outcome text not null check (outcome in ('approved','rejected')),
    reason text not null,
    decided_at timestamptz not null default clock_timestamp(),
    unique (revision_id, outcome)
);
create table rt_reviews.response_publications (
    review_id uuid primary key references rt_reviews.management_responses(review_id) on delete cascade,
    revision_id uuid not null,
    outcome text generated always as ('approved'::text) stored,
    foreign key (revision_id, review_id) references rt_reviews.response_revisions(id, review_id) on delete cascade,
    foreign key (revision_id, outcome) references rt_reviews.response_decisions(revision_id, outcome) on delete cascade
);
create table rt_reviews.feedback_reports (
    id uuid primary key default gen_random_uuid(),
    reporter text not null references rt_auth."user"(id) on delete cascade,
    review_revision uuid references rt_reviews.revisions(id) on delete cascade,
    response_revision uuid references rt_reviews.response_revisions(id) on delete cascade,
    category text not null check (category in ('privacy','threats','spam','inaccurate','conflict_of_interest','other')),
    submitted_at timestamptz not null default clock_timestamp(),
    check (num_nonnulls(review_revision,response_revision)=1),
    unique (reporter,review_revision),
    unique (reporter,response_revision)
);
create index feedback_reports_rate_idx on rt_reviews.feedback_reports(reporter,submitted_at);
create table rt_reviews.report_decisions (
    report_id uuid primary key references rt_reviews.feedback_reports(id) on delete cascade,
    employee text references rt_auth."user"(id) on delete set null,
    outcome text not null check (outcome in ('dismissed','suspended')),
    reason text not null,
    decided_at timestamptz not null default clock_timestamp()
);
create table rt_reviews.review_appeals (
    id uuid primary key default gen_random_uuid(),
    review_revision uuid not null references rt_reviews.revisions(id) on delete cascade,
    moderation_decision uuid unique references rt_reviews.moderation_decisions(id) on delete cascade,
    suspension uuid unique references rt_reviews.publication_actions(id) on delete cascade,
    cutoff_number integer not null,
    statement text not null check (char_length(statement) between 1 and 1000),
    submitted_at timestamptz not null default clock_timestamp(),
    check (num_nonnulls(moderation_decision,suspension)=1)
);
create table rt_reviews.appeal_decisions (
    appeal_id uuid primary key references rt_reviews.review_appeals(id) on delete cascade,
    employee text references rt_auth."user"(id) on delete set null,
    outcome text not null check (outcome in ('upheld','overturned')),
    reason text not null,
    restored_revision uuid references rt_reviews.revisions(id) on delete cascade,
    decided_at timestamptz not null default clock_timestamp()
);

create function rt_reviews.case_actor(session_id text) returns text language plpgsql
security definer set search_path=pg_catalog as $$
declare actor text := rt_reviews.actor(session_id,false);
begin
    if actor is null then raise exception 'Verified session required' using errcode='42501'; end if;
    return actor;
end;
$$;

create function rt_reviews.authority_employee(session_id text) returns text language plpgsql
security definer set search_path=pg_catalog as $$
declare employee text := rt_reviews.actor(session_id,true);
begin
    if not exists (select from rt_access.principals p join rt_access.role_permissions rp using(role)
        where p.user_id=employee and rp.permission='accounts.manage') then
        raise exception 'Authority permission required' using errcode='42501';
    end if;
    return employee;
end;
$$;

create function rt_reviews.public_text_safe(body text) returns boolean language sql immutable strict
set search_path=pg_catalog as $$
    select body !~* $pattern$[[:alnum:]._%+\-]+@[[:alnum:].\-]+\.[[:alpha:]]{2,}|\m(apt\.?|apartment|unit|suite)[[:space:]]*#?[[:space:]]*[0-9]+[[:alpha:]]?\M|\m[0-9]{3}[[:space:].\-)]*[0-9]{3}[[:space:].\-]*[0-9]{4}\M$pattern$
       and body !~ $pattern$\m[0-9]{4}-[0-9]{2}-[0-9]{2}\M|\m[0-9]{1,2}/[0-9]{1,2}/[0-9]{2,4}\M$pattern$;
$$;

create function rt_reviews.public_response(target uuid, parent uuid)
returns table(id uuid, report_token uuid, body text) language sql stable set search_path=pg_catalog as $$
    select v.id,v.report_token,v.body from rt_reviews.response_publications p
    join rt_reviews.response_revisions v on v.id=p.revision_id
    join rt_reviews.management_authority a on a.id=v.authority_id and a.status='verified'
    join rt_access.principals actor on actor.user_id=a.account_id and actor.status='active'
    where p.review_id=target and v.review_revision=parent and rt_reviews.public_text_safe(v.body);
$$;

create function rt_reviews.public_review_target(token uuid)
returns table(review_id uuid, revision_id uuid, building_id uuid) language sql stable set search_path=pg_catalog as $$
    select r.id,v.id,r.building_id from rt_reviews.revisions v
    join rt_reviews.publications p on p.revision_id=v.id
    join rt_reviews.reviews r on r.id=p.review_id
    join rt_residency.claims c on c.id=r.claim_id and c.status='verified'
    join rt_access.principals actor on actor.user_id=r.author_id and actor.status='active'
    join public.building_identifiers b on b.building_id=r.building_id and b.identifier_type='bin'
    join public.catalog_public_building_profiles published on published.bin=b.identifier_value
    where v.report_token=token and rt_reviews.public_text_safe(v.body);
$$;

create function rt_reviews.report_feedback(session_id text, token uuid, response boolean, category text)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare
    complainant text := rt_reviews.case_actor(session_id);
    target uuid;
begin
    if category is null or category not in ('privacy','threats','spam','inaccurate','conflict_of_interest','other') then
        raise exception 'Invalid category' using errcode='22023';
    end if;
    perform pg_advisory_xact_lock(hashtextextended('feedback-report:'||complainant,0));
    if (select count(*) from rt_reviews.feedback_reports f where f.reporter=complainant
        and f.submitted_at > clock_timestamp()-interval '24 hours') >= 5 then
        raise exception 'Daily limit' using errcode='RT013';
    end if;
    if response then
        select eligible.id into target from rt_reviews.response_revisions v
        join rt_reviews.revisions parent on parent.id=v.review_revision
        join lateral rt_reviews.public_review_target(parent.report_token) t on true
        join lateral rt_reviews.public_response(t.review_id,t.revision_id) eligible on eligible.id=v.id
        where v.report_token=token;
    else
        select t.revision_id into target from rt_reviews.public_review_target(token) t;
    end if;
    if target is null then raise exception 'Publication unavailable' using errcode='RT011'; end if;
    insert into rt_reviews.feedback_reports(reporter,review_revision,response_revision,category)
        values(complainant,case when not response then target end,case when response then target end,category)
        on conflict do nothing;
end;
$$;

create function rt_reviews.request_authority(session_id text, target_bin text, organization text)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare actor text := rt_reviews.case_actor(session_id);
begin
    if organization is null or char_length(btrim(organization)) not between 2 and 120
        or not rt_reviews.public_text_safe(organization) then
        raise exception 'Provide the public organization name' using errcode='22023';
    end if;
    perform pg_advisory_xact_lock(hashtextextended('management-authority:'||actor,0));
    if (select count(*) from rt_reviews.management_authority a where a.account_id=actor and a.status='pending') >= 10 then
        raise exception 'Too many pending requests' using errcode='RT013';
    end if;
    insert into rt_reviews.management_authority(account_id,building_id,organization)
    select actor,b.building_id,btrim(request_authority.organization) from public.building_identifiers b
    join public.catalog_public_building_profiles p on p.bin=b.identifier_value
    where b.identifier_type='bin' and b.identifier_value=target_bin on conflict do nothing;
end;
$$;

create function rt_reviews.decide_authority(session_id text, target uuid, result text, checked boolean)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare employee text := rt_reviews.authority_employee(session_id);
begin
    update rt_reviews.management_authority set status=result
    where id=target and account_id<>employee and status<>result and
        (result='verified' and status in ('pending','suspended') and checked is true
        or result='suspended' and status='verified' or result='revoked' and status<>'revoked');
    if not found then raise exception 'Authority changed or unavailable' using errcode='RT011'; end if;
    if result<>'verified' then
        delete from rt_reviews.response_publications p using rt_reviews.response_revisions v
        where p.revision_id=v.id and v.authority_id=target;
    end if;
    insert into rt_reviews.authority_events(authority_id,employee,outcome) values(target,employee,result);
end;
$$;

create function rt_reviews.submit_response(session_id text, token uuid, body text)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare
    actor text := rt_reviews.case_actor(session_id);
    target record;
    authority uuid;
begin
    if body is null or char_length(btrim(body)) not between 1 and 3000 or not rt_reviews.public_text_safe(body) then
        raise exception 'Invalid public text' using errcode='22023';
    end if;
    select * into target from rt_reviews.public_review_target(token);
    if not found then raise exception 'Publication unavailable' using errcode='RT011'; end if;
    if exists (select from rt_reviews.reviews where id=target.review_id and author_id=actor) then
        raise exception 'Cannot respond to your own review' using errcode='42501';
    end if;
    select id into authority from rt_reviews.management_authority a
        where a.account_id=actor and a.building_id=target.building_id and a.status='verified' for update;
    if not found then raise exception 'Building authority required' using errcode='42501'; end if;
    perform 1 from rt_reviews.publications where review_id=target.review_id and revision_id=target.revision_id for share;
    if not found then raise exception 'Publication changed' using errcode='RT011'; end if;
    insert into rt_reviews.management_responses(review_id,building_id) values(target.review_id,target.building_id) on conflict do nothing;
    perform 1 from rt_reviews.management_responses where review_id=target.review_id for update;
    if (select count(*) from rt_reviews.response_revisions v where v.review_id=target.review_id
      and v.authority_id=authority and v.submitted_at > clock_timestamp()-interval '24 hours') >= 5 then
        raise exception 'Try again later' using errcode='RT013';
    end if;
    insert into rt_reviews.response_revisions(review_id,building_id,authority_id,review_revision,body)
        values(target.review_id,target.building_id,authority,target.revision_id,btrim(body));
end;
$$;

create function rt_reviews.decide_response(session_id text, target uuid, result text, reason text)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare
    employee text := rt_reviews.moderator(session_id);
    item record;
begin
    if (result='approved' and reason='policy_checked'
        or result='rejected' and reason in ('privacy','threats','spam','conflict_of_interest','abuse')) is not true then
        raise exception 'Invalid response decision' using errcode='22023';
    end if;
    select v.* into item from rt_reviews.response_revisions v
    join rt_reviews.management_authority a on a.id=v.authority_id and a.account_id<>employee and a.status='verified'
    join rt_reviews.reviews r on r.id=v.review_id and r.author_id<>employee
    where v.id=target for update of a;
    if not found then raise exception 'Response unavailable' using errcode='42501'; end if;
    perform 1 from rt_reviews.publications where review_id=item.review_id and revision_id=item.review_revision for share;
    if not found then raise exception 'Parent publication changed' using errcode='RT011'; end if;
    perform 1 from rt_reviews.management_responses where review_id=item.review_id for update;
    if exists (select from rt_reviews.response_revisions v join rt_reviews.response_decisions d on d.revision_id=v.id
        where v.review_id=item.review_id and (v.submitted_at,v.id)>(item.submitted_at,item.id)) then
        raise exception 'Newer decision exists' using errcode='RT011';
    end if;
    insert into rt_reviews.response_decisions(revision_id,employee,outcome,reason)
        values(target,employee,result,reason) on conflict do nothing;
    if not found then raise exception 'Response already decided' using errcode='RT011'; end if;
    if result='approved' then
        insert into rt_reviews.response_publications(review_id,revision_id) values(item.review_id,target)
        on conflict(review_id) do update set revision_id=excluded.revision_id;
    end if;
end;
$$;

create function rt_reviews.decide_report(session_id text, target uuid, result text, reason text)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare
    employee text := rt_reviews.moderator(session_id);
    item record;
begin
    if (result='dismissed' and reason in ('no_violation','insufficient_evidence')
        or result='suspended' and reason in ('privacy','threats','spam','abuse','conflict_of_interest','coordination')) is not true then
        raise exception 'Invalid report decision' using errcode='22023';
    end if;
    select f.* into item from rt_reviews.feedback_reports f
    left join rt_reviews.revisions v on v.id=f.review_revision
    left join rt_reviews.response_revisions rv on rv.id=f.response_revision
    join rt_reviews.reviews r on r.id=coalesce(v.review_id,rv.review_id)
    left join rt_reviews.management_authority a on a.id=rv.authority_id
    where f.id=target and f.reporter<>employee and r.author_id<>employee
        and a.account_id is distinct from employee for update of f;
    if not found then raise exception 'Report unavailable' using errcode='42501'; end if;
    insert into rt_reviews.report_decisions(report_id,employee,outcome,reason)
        values(target,employee,result,reason) on conflict do nothing;
    if not found then raise exception 'Report already decided' using errcode='RT011'; end if;
    if result='suspended' then
        if item.review_revision is not null then
            perform rt_reviews.moderate(session_id,item.review_revision,'suspended',reason,false,false);
        else
            delete from rt_reviews.response_publications where revision_id=item.response_revision;
            if not found then raise exception 'Response changed' using errcode='RT011'; end if;
        end if;
    end if;
end;
$$;

create function rt_reviews.appeal_availability(target uuid)
returns table(revision uuid, decision uuid, suspension uuid, cutoff integer) language sql set search_path=pg_catalog as $$
    select coalesce(a.revision_id,v.id),case when a.id is null then d.id end,
       case when a.action='suspended' then a.id end,v.revision_number
    from rt_reviews.reviews r
    join lateral (select * from rt_reviews.revisions where review_id=r.id and submitted_at is not null
                  order by revision_number desc limit 1) v on true
    left join rt_reviews.moderation_decisions d on d.revision_id=v.id and d.outcome in ('rejected','changes_requested')
    left join lateral (select * from rt_reviews.publication_actions where review_id=r.id
        and cutoff_number>=v.revision_number order by decided_at desc,id desc limit 1) a on true
    where r.id=target and (a.action='suspended' or a.id is null and d.id is not null)
      and not exists (select from rt_reviews.review_appeals current
        where current.moderation_decision=d.id and a.id is null or current.suspension=a.id);
$$;

create function rt_reviews.submit_appeal(session_id text, target uuid, statement text)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare actor text := rt_reviews.case_actor(session_id);
begin
    if statement is null or char_length(btrim(statement)) not between 1 and 1000 then
        raise exception 'Explanation required' using errcode='22023';
    end if;
    perform 1 from rt_reviews.reviews r join rt_residency.claims c on c.id=r.claim_id
        where r.id=target and r.author_id=actor for update of c;
    if not found then raise exception 'Review unavailable' using errcode='42501'; end if;
    insert into rt_reviews.review_appeals(review_revision,moderation_decision,suspension,cutoff_number,statement)
        select revision,decision,suspension,cutoff,btrim(submit_appeal.statement) from rt_reviews.appeal_availability(target);
    if not found then raise exception 'Appeal unavailable' using errcode='RT011'; end if;
end;
$$;

create function rt_reviews.decide_appeal(session_id text, target uuid, result text, reason text, independent boolean)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare
    employee text := rt_reviews.moderator(session_id);
    item record;
    restored uuid;
    latest integer;
begin
    if (result='upheld' and reason in ('policy_applies','insufficient_evidence')
        or result='overturned' and reason='policy_checked') is not true then
        raise exception 'Invalid appeal decision' using errcode='22023';
    end if;
    select a.*,r.id as review_id,c.status as residency,v.body into item
    from rt_reviews.review_appeals a join rt_reviews.revisions v on v.id=a.review_revision
    join rt_reviews.reviews r on r.id=v.review_id join rt_residency.claims c on c.id=r.claim_id
    where a.id=target for update of c;
    if not found or not rt_reviews.can_review_appeal(session_id,item.review_id) then
        raise exception 'Independent moderator required' using errcode='42501';
    end if;
    if exists(select from rt_reviews.appeal_decisions where appeal_id=target) then
        raise exception 'Appeal already decided' using errcode='RT011';
    end if;
    if result='overturned' then
        select max(revision_number) into latest from rt_reviews.revisions where review_id=item.review_id;
        if item.residency<>'verified' or latest<>item.cutoff_number
           or exists(select from rt_reviews.publication_actions
                    where review_id=item.review_id and decided_at>=item.submitted_at) then
            raise exception 'Review or residency changed' using errcode='RT011';
        end if;
        -- Preserve the original adverse decision and author text. Publish an identical
        -- copy as a new revision, using the ordinary approval and rating transaction.
        insert into rt_reviews.revisions(review_id,revision_number,body)
          values(item.review_id,latest+1,item.body) returning id into restored;
        insert into rt_reviews.revision_scores(revision_id,indicator_id,score)
          select restored,indicator_id,score from rt_reviews.revision_scores where revision_id=item.review_revision;
        update rt_reviews.revisions set submitted_at=clock_timestamp() where id=restored;
        perform rt_reviews.moderate(session_id,restored,'approved','policy_checked',true,coalesce(independent,false));
    end if;
    insert into rt_reviews.appeal_decisions(appeal_id,employee,outcome,reason,restored_revision)
        values(target,employee,result,reason,restored);
end;
$$;

create function rt_reviews.my_casework(session_id text) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare actor text := rt_reviews.case_actor(session_id);
begin
    return jsonb_build_object(
        'appealable', (select coalesce(jsonb_agg(r.id),'[]') from rt_reviews.reviews r
            join lateral rt_reviews.appeal_availability(r.id) available on true where r.author_id=actor),
        'appeals', (select coalesce(jsonb_agg(jsonb_build_object('status',coalesce(d.outcome,'pending'),
            'reason',d.reason,'building',b.identifier_value) order by a.submitted_at desc),'[]')
            from rt_reviews.review_appeals a join rt_reviews.revisions v on v.id=a.review_revision
            join rt_reviews.reviews r on r.id=v.review_id and r.author_id=actor
            left join public.building_identifiers b on b.building_id=r.building_id and b.identifier_type='bin'
            left join rt_reviews.appeal_decisions d on d.appeal_id=a.id),
        'authorities', (select coalesce(jsonb_agg(jsonb_build_object('organization',a.organization,
            'status',a.status,'building',b.identifier_value) order by b.identifier_value),'[]')
            from rt_reviews.management_authority a left join public.building_identifiers b
                on b.building_id=a.building_id and b.identifier_type='bin' where a.account_id=actor),
        'responses', (select coalesce(jsonb_agg(jsonb_build_object('text',v.body,
            'status',coalesce(d.outcome,'pending'),'reason',d.reason,'building',b.identifier_value) order by v.submitted_at desc),'[]')
            from rt_reviews.response_revisions v join rt_reviews.management_authority a on a.id=v.authority_id and a.account_id=actor
            left join public.building_identifiers b on b.building_id=v.building_id and b.identifier_type='bin'
            left join rt_reviews.response_decisions d on d.revision_id=v.id)
    );
end;
$$;

create function rt_reviews.casework_queue(session_id text, queue text, page_number integer) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare acting_staff text;
begin
    if page_number is null or page_number not between 1 and 10000 then raise exception 'Invalid page' using errcode='22023'; end if;
    if queue='authority' then
        acting_staff := rt_reviews.authority_employee(session_id);
        return (select coalesce(jsonb_agg(to_jsonb(a)),'[]') from (
            select a.id,a.organization,a.status,b.identifier_value as building,u.email as applicant_email,
                (select coalesce(jsonb_agg(jsonb_build_object('status',e.outcome,'at',e.decided_at)
                    order by e.decided_at desc),'[]') from rt_reviews.authority_events e where e.authority_id=a.id) as history
            from rt_reviews.management_authority a join public.building_identifiers b
            on b.building_id=a.building_id and b.identifier_type='bin'
            join rt_auth."user" u on u.id=a.account_id
            where a.account_id<>acting_staff order by (a.status='pending') desc,a.id limit 21 offset (page_number-1)*20
        ) a);
    end if;
    acting_staff := rt_reviews.moderator(session_id);
    if queue='reports' then
        return (select coalesce(jsonb_agg(to_jsonb(a)),'[]') from (
            select f.id,f.category,coalesce(v.body,rv.body) as text,
                d.outcome as status,d.reason,d.decided_at, f.response_revision is not null as response,
                b.identifier_value as building
            from rt_reviews.feedback_reports f
            left join rt_reviews.revisions v on v.id=f.review_revision
            left join rt_reviews.response_revisions rv on rv.id=f.response_revision
            join rt_reviews.reviews r on r.id=coalesce(v.review_id,rv.review_id)
            join public.building_identifiers b on b.building_id=r.building_id and b.identifier_type='bin'
            left join rt_reviews.management_authority grantor on grantor.id=rv.authority_id
            left join rt_reviews.report_decisions d on d.report_id=f.id
            where f.reporter<>acting_staff and r.author_id<>acting_staff and grantor.account_id is distinct from acting_staff
            order by (d.report_id is null) desc,(f.category in ('privacy','threats')) desc,f.submitted_at desc,f.id
            limit 21 offset (page_number-1)*20
        ) a);
    elsif queue='appeals' then
        return (select coalesce(jsonb_agg(to_jsonb(a)),'[]') from (
            select a.id,a.statement,v.body as text,coalesce(m.reason_code,s.reason_code) as original_reason,
                d.outcome as status,d.reason,d.decided_at,b.identifier_value as building
            from rt_reviews.review_appeals a join rt_reviews.revisions v on v.id=a.review_revision
            join rt_reviews.reviews r on r.id=v.review_id
            join public.building_identifiers b on b.building_id=r.building_id and b.identifier_type='bin'
            left join rt_reviews.moderation_decisions m on m.id=a.moderation_decision
            left join rt_reviews.publication_actions s on s.id=a.suspension
            left join rt_reviews.appeal_decisions d on d.appeal_id=a.id
            where (d.employee=acting_staff or rt_reviews.can_review_appeal(session_id,r.id))
            order by (d.appeal_id is null) desc,a.submitted_at desc,a.id limit 21 offset (page_number-1)*20
        ) a);
    elsif queue='responses' then
        return (select coalesce(jsonb_agg(to_jsonb(a)),'[]') from (
            select v.id,v.body as text,parent.body as review_text,d.outcome as status,d.reason,d.decided_at,
                b.identifier_value as building
            from rt_reviews.response_revisions v join rt_reviews.revisions parent on parent.id=v.review_revision
            join rt_reviews.management_authority a on a.id=v.authority_id
            join rt_reviews.reviews r on r.id=v.review_id
            join public.building_identifiers b on b.building_id=v.building_id and b.identifier_type='bin'
            left join rt_reviews.response_decisions d on d.revision_id=v.id
            where a.account_id<>acting_staff and r.author_id<>acting_staff
            order by (d.revision_id is null) desc,v.submitted_at desc,v.id limit 21 offset (page_number-1)*20
        ) a);
    end if;
    raise exception 'Invalid queue' using errcode='22023';
end;
$$;

alter function rt_access.replay_recovery(jsonb,timestamptz) rename to replay_residency_recovery;
create function rt_access.replay_recovery(events jsonb,snapshot_at timestamptz) returns void
language plpgsql security definer set search_path=pg_catalog as $$
begin
    perform rt_access.replay_residency_recovery(events,snapshot_at);
    delete from rt_reviews.response_publications;
    update rt_reviews.management_authority set status='suspended' where status='verified';
end;
$$;
revoke all on function rt_access.replay_recovery(jsonb,timestamptz) from public;

revoke all on function rt_reviews.case_actor(text),rt_reviews.authority_employee(text),rt_reviews.keep_response_revision(),
    rt_reviews.public_text_safe(text),rt_reviews.public_response(uuid,uuid),rt_reviews.public_review_target(uuid),
    rt_reviews.appeal_availability(uuid),rt_reviews.report_feedback(text,uuid,boolean,text),
    rt_reviews.request_authority(text,text,text),rt_reviews.decide_authority(text,uuid,text,boolean),
    rt_reviews.submit_response(text,uuid,text),rt_reviews.decide_response(text,uuid,text,text),
    rt_reviews.decide_report(text,uuid,text,text),rt_reviews.submit_appeal(text,uuid,text),
    rt_reviews.decide_appeal(text,uuid,text,text,boolean),rt_reviews.my_casework(text),
    rt_reviews.casework_queue(text,text,integer) from public;
grant execute on function rt_reviews.report_feedback(text,uuid,boolean,text),rt_reviews.request_authority(text,text,text),
    rt_reviews.submit_response(text,uuid,text),rt_reviews.submit_appeal(text,uuid,text),rt_reviews.my_casework(text)
    to renttruth_review_runtime;
grant execute on function rt_reviews.decide_authority(text,uuid,text,boolean),rt_reviews.decide_response(text,uuid,text,text),
    rt_reviews.decide_report(text,uuid,text,text),rt_reviews.decide_appeal(text,uuid,text,text,boolean),
    rt_reviews.casework_queue(text,text,integer) to renttruth_review_moderator;

commit;
