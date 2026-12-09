begin;

-- A verified affiliation is historical, even after its authority is suspended or revoked.
create table rt_reviews.staff_building_conflicts (
    account_id text not null references rt_auth."user"(id) on delete cascade,
    building_id uuid not null references public.buildings(id),
    primary key (account_id, building_id)
);
insert into rt_reviews.staff_building_conflicts(account_id,building_id)
select a.account_id,a.building_id from rt_reviews.management_authority a
where a.status in ('verified','suspended') or exists (
    select from rt_reviews.authority_events e where e.authority_id=a.id and e.outcome='verified'
);

create function rt_reviews.lock_staff_affiliation(account_id text) returns void
language sql set search_path=pg_catalog as $$
    select pg_advisory_xact_lock(hashtextextended('staff-building-affiliations:'||account_id,0));
$$;

create function rt_reviews.record_staff_affiliation() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
    if new.status='verified' then
        perform rt_reviews.lock_staff_affiliation(new.account_id);
        insert into rt_reviews.staff_building_conflicts(account_id,building_id)
            values(new.account_id,new.building_id) on conflict do nothing;
    end if;
    return new;
end;
$$;
create trigger record_staff_affiliation before insert or update of status on rt_reviews.management_authority
    for each row execute function rt_reviews.record_staff_affiliation();

create function rt_reviews.staff_building_allowed(employee text, building uuid) returns boolean
language sql stable set search_path=pg_catalog as $$
    select not exists (select from rt_reviews.staff_building_conflicts
        where account_id=employee and building_id=building);
$$;

create function rt_reviews.assert_staff_building(employee text, building uuid) returns void
language plpgsql set search_path=pg_catalog as $$
begin
    if not rt_reviews.staff_building_allowed(employee,building) then
        raise exception 'Building conflict of interest' using errcode='RT014';
    end if;
end;
$$;

-- A removal event belongs to the response revision, never to its complainant.
create table rt_reviews.response_removals (
    revision_id uuid primary key references rt_reviews.response_revisions(id) on delete cascade,
    employee text references rt_auth."user"(id) on delete set null,
    reason text not null check (reason in ('privacy','threats','spam','abuse','conflict_of_interest','coordination')),
    decided_at timestamptz not null default clock_timestamp()
);
insert into rt_reviews.response_removals(revision_id,employee,reason,decided_at)
select distinct on (f.response_revision) f.response_revision,d.employee,d.reason,d.decided_at
from rt_reviews.report_decisions d join rt_reviews.feedback_reports f on f.id=d.report_id
where f.response_revision is not null and d.outcome='suspended'
order by f.response_revision,d.decided_at,d.report_id;

revoke execute on function rt_residency.open_claim(text,uuid) from renttruth_review_runtime;
revoke execute on function rt_residency.decide_case(text,uuid,text,text,date) from renttruth_residency_verifier;


create or replace function rt_reviews.moderator(session_id text) returns text
language plpgsql security definer set search_path = pg_catalog as $$
declare
    staff text := rt_reviews.actor(session_id, true);
begin
    if not exists (select from rt_access.principals p join rt_access.role_permissions rp using (role)
        where p.user_id = staff and rp.permission = 'moderation.queue') then
        raise exception 'Moderation permission required' using errcode = '42501';
    end if;
    perform rt_reviews.lock_staff_affiliation(staff);
    return staff;
end;
$$;

create or replace function rt_reviews.decide_authority(session_id text, target uuid, result text, checked boolean)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare employee text := rt_reviews.authority_employee(session_id);
begin
    perform rt_reviews.lock_staff_affiliation(account_id) from rt_reviews.management_authority where id=target;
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

create or replace function rt_reviews.moderate(session_id text, target uuid, action text, reason text, checked boolean, independent boolean)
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

    perform rt_reviews.assert_staff_building(staff,subject.building_id);
    if action='approved' and exists (select from rt_reviews.revisions where id=target and not rt_reviews.public_text_safe(body)) then
        raise exception 'Privacy violations require a new author revision' using errcode='RT015';
    end if;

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

create or replace function rt_reviews.moderation_queue(session_id text, selection text, page_number integer) returns jsonb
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
        where v.submitted_at is not null and r.author_id<>staff
          and rt_reviews.staff_building_allowed(staff,r.building_id) and (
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

create or replace function rt_reviews.moderation_history(session_id text, target uuid) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare staff text := rt_reviews.moderator(session_id);
begin
    perform rt_reviews.assert_staff_building(staff,building_id) from rt_reviews.reviews where id=target;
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

create or replace function rt_reviews.can_review_appeal(session_id text, target uuid) returns boolean
language plpgsql security definer set search_path = pg_catalog as $$
declare staff text := rt_reviews.moderator(session_id);
begin
    return exists (select from rt_reviews.reviews r where r.id=target and r.author_id<>staff
        and rt_reviews.staff_building_allowed(staff,r.building_id))
        and not exists (select from rt_reviews.moderation_decisions d where d.review_id=target and d.moderator_id=staff)
        and not exists (select from rt_reviews.publication_actions a where a.review_id=target and a.actor_id=staff);
end;
$$;

create or replace function rt_reviews.decide_report(session_id text, target uuid, result text, reason text)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare
    employee text := rt_reviews.moderator(session_id);
    item record;
begin
    if (result='dismissed' and reason in ('no_violation','insufficient_evidence')
        or result='suspended' and reason in ('privacy','threats','spam','abuse','conflict_of_interest','coordination')) is not true then
        raise exception 'Invalid report decision' using errcode='22023';
    end if;
    select f.*,r.building_id into item from rt_reviews.feedback_reports f
    left join rt_reviews.revisions v on v.id=f.review_revision
    left join rt_reviews.response_revisions rv on rv.id=f.response_revision
    join rt_reviews.reviews r on r.id=coalesce(v.review_id,rv.review_id)
    left join rt_reviews.management_authority a on a.id=rv.authority_id
    where f.id=target and f.reporter<>employee and r.author_id<>employee
        and a.account_id is distinct from employee for update of f;
    if not found then raise exception 'Report unavailable' using errcode='42501'; end if;
    perform rt_reviews.assert_staff_building(employee,item.building_id);
    insert into rt_reviews.report_decisions(report_id,employee,outcome,reason)
        values(target,employee,result,reason) on conflict do nothing;
    if not found then raise exception 'Report already decided' using errcode='RT011'; end if;
    if result='suspended' then
        if item.review_revision is not null then
            perform rt_reviews.moderate(session_id,item.review_revision,'suspended',reason,false,false);
        else
            delete from rt_reviews.response_publications where revision_id=item.response_revision;
            if not found then raise exception 'Response changed' using errcode='RT011'; end if;
            insert into rt_reviews.response_removals(revision_id,employee,reason)
                values(item.response_revision,employee,reason);
        end if;
    end if;
end;
$$;

create or replace function rt_reviews.decide_response(session_id text, target uuid, result text, reason text)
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
    perform rt_reviews.assert_staff_building(employee,item.building_id);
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

create or replace function rt_reviews.decide_appeal(session_id text, target uuid, result text, reason text, independent boolean)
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
    select a.*,r.id as review_id,r.building_id,c.status as residency,v.body into item
    from rt_reviews.review_appeals a join rt_reviews.revisions v on v.id=a.review_revision
    join rt_reviews.reviews r on r.id=v.review_id join rt_residency.claims c on c.id=r.claim_id
    where a.id=target for update of c;
    if not found then raise exception 'Appeal unavailable' using errcode='42501'; end if;
    perform rt_reviews.assert_staff_building(employee,item.building_id);
    if not rt_reviews.can_review_appeal(session_id,item.review_id) then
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

create or replace function rt_reviews.casework_queue(session_id text, queue text, page_number integer) returns jsonb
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
            where rt_reviews.staff_building_allowed(acting_staff,r.building_id)
              and f.reporter<>acting_staff and r.author_id<>acting_staff and grantor.account_id is distinct from acting_staff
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
            where rt_reviews.staff_building_allowed(acting_staff,r.building_id)
              and (d.employee=acting_staff or rt_reviews.can_review_appeal(session_id,r.id))
            order by (d.appeal_id is null) desc,a.submitted_at desc,a.id limit 21 offset (page_number-1)*20
        ) a);
    elsif queue='responses' then
        return (select coalesce(jsonb_agg(to_jsonb(a)),'[]') from (
            select v.id,v.body as text,parent.body as review_text,case when removal.revision_id is not null then 'suspended' else d.outcome end as status,
                coalesce(removal.reason,d.reason) as reason,coalesce(removal.decided_at,d.decided_at) as decided_at,
                b.identifier_value as building
            from rt_reviews.response_revisions v join rt_reviews.revisions parent on parent.id=v.review_revision
            join rt_reviews.management_authority a on a.id=v.authority_id
            join rt_reviews.reviews r on r.id=v.review_id
            join public.building_identifiers b on b.building_id=v.building_id and b.identifier_type='bin'
            left join rt_reviews.response_decisions d on d.revision_id=v.id
            left join rt_reviews.response_removals removal on removal.revision_id=v.id
            where rt_reviews.staff_building_allowed(acting_staff,r.building_id)
              and a.account_id<>acting_staff and r.author_id<>acting_staff
            order by (d.revision_id is null) desc,v.submitted_at desc,v.id limit 21 offset (page_number-1)*20
        ) a);
    end if;
    raise exception 'Invalid queue' using errcode='22023';
end;
$$;

create function rt_reviews.assert_staff_case_scope(session_id text, target uuid, kind text) returns void
language plpgsql security definer set search_path=pg_catalog as $$
declare
    employee text := rt_reviews.moderator(session_id);
    building uuid;
begin
    case kind
    when 'review' then
        select building_id into building from rt_reviews.reviews where id=target;
    when 'revision' then
        select r.building_id into building from rt_reviews.revisions v
            join rt_reviews.reviews r on r.id=v.review_id where v.id=target;
    when 'appeal' then
        select r.building_id into building from rt_reviews.review_appeals a
            join rt_reviews.revisions v on v.id=a.review_revision join rt_reviews.reviews r on r.id=v.review_id where a.id=target;
    when 'report' then
        select r.building_id into building from rt_reviews.feedback_reports f
            left join rt_reviews.revisions v on v.id=f.review_revision
            left join rt_reviews.response_revisions rv on rv.id=f.response_revision
            join rt_reviews.reviews r on r.id=coalesce(v.review_id,rv.review_id) where f.id=target;
    when 'response' then
        select building_id into building from rt_reviews.response_revisions where id=target;
    else raise exception 'Invalid subject' using errcode='22023';
    end case;
    perform rt_reviews.assert_staff_building(employee,building);
end;
$$;

-- Remove previously active publications rejected by the same safety filter as public text.
-- Retain the original revision and explicitly record this automated suspension.
with removed as (
    delete from rt_reviews.publications p using rt_reviews.revisions v
    where v.id=p.revision_id and not rt_reviews.public_text_safe(v.body)
    returning p.review_id,p.revision_id
)
insert into rt_reviews.publication_actions(review_id,revision_id,cutoff_number,action,reason_code)
select removed.review_id,removed.revision_id,max(v.revision_number),'suspended','privacy'
from removed join rt_reviews.revisions v on v.review_id=removed.review_id and v.submitted_at is not null
group by removed.review_id,removed.revision_id;

create or replace view rt_reviews.rating_inputs as
select r.building_id, r.id as review_id, s.indicator_id, s.score
from rt_reviews.rating_admissions a
join rt_reviews.reviews r on r.id = a.review_id
join rt_residency.claims c on c.id = r.claim_id and c.status = 'verified'
join rt_access.principals actor on actor.user_id = r.author_id and actor.status = 'active'
join rt_reviews.publications p on p.review_id = a.review_id
join rt_reviews.revisions v on v.id = p.revision_id and rt_reviews.public_text_safe(v.body)
join rt_reviews.revision_scores s on s.revision_id = p.revision_id
where s.score is not null;

create or replace function rt_reviews.my_casework(session_id text) returns jsonb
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
            'status',case when removal.revision_id is not null then 'suspended' else coalesce(d.outcome,'pending') end,
            'reason',coalesce(removal.reason,d.reason),'building',b.identifier_value) order by v.submitted_at desc),'[]')
            from rt_reviews.response_revisions v join rt_reviews.management_authority a on a.id=v.authority_id and a.account_id=actor
            left join public.building_identifiers b on b.building_id=v.building_id and b.identifier_type='bin'
            left join rt_reviews.response_decisions d on d.revision_id=v.id
            left join rt_reviews.response_removals removal on removal.revision_id=v.id)
    );
end;
$$;

revoke all on function rt_reviews.lock_staff_affiliation(text),rt_reviews.record_staff_affiliation(),
    rt_reviews.staff_building_allowed(text,uuid),rt_reviews.assert_staff_building(text,uuid),
    rt_reviews.assert_staff_case_scope(text,uuid,text) from public;
grant execute on function rt_reviews.assert_staff_case_scope(text,uuid,text) to renttruth_review_moderator;

commit;
