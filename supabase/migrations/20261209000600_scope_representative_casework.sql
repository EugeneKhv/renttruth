begin;

create or replace function rt_reviews.authority_employee(session_id text) returns text language plpgsql
security definer set search_path=pg_catalog as $$
declare employee text := rt_reviews.actor(session_id,true);
begin
    perform 1 from rt_access.principals p join rt_access.role_permissions rp using(role)
        where p.user_id=employee and rp.permission='accounts.manage' for share of p,rp;
    if not found then
        raise exception 'Authority permission required' using errcode='42501';
    end if;
    return employee;
end;
$$;

create or replace function rt_reviews.decide_authority(session_id text, target uuid, result text, checked boolean)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare
    employee text := rt_reviews.authority_employee(session_id);
    applicant text;
    building uuid;
    linked_account text;
begin
    select account_id,building_id into applicant,building from rt_reviews.management_authority where id=target;
    if not found or applicant=employee then
        raise exception 'Authority changed or unavailable' using errcode='RT011';
    end if;

    -- Verification can add an affiliation, so lock both parties in consistent order.
    for linked_account in select distinct id collate "C" from unnest(array[employee,applicant]) ids(id) order by 1 loop
        perform rt_reviews.lock_staff_affiliation(linked_account);
    end loop;
    perform rt_reviews.assert_staff_building(employee,building);
    update rt_reviews.management_authority set status=result
    where id=target and account_id=applicant and building_id=building and status<>result and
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

create or replace function rt_reviews.casework_queue(session_id text, queue text, page_number integer) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare acting_staff text;
begin
    if page_number is null or page_number not between 1 and 10000 then raise exception 'Invalid page' using errcode='22023'; end if;
    if queue='authority' then
        acting_staff := rt_reviews.authority_employee(session_id);
        perform rt_reviews.lock_staff_affiliation(acting_staff);
        return (select coalesce(jsonb_agg(to_jsonb(a)),'[]') from (
            select a.id,a.organization,a.status,b.identifier_value as building,u.email as applicant_email,
                (select coalesce(jsonb_agg(jsonb_build_object('status',e.outcome,'at',e.decided_at)
                    order by e.decided_at desc),'[]') from rt_reviews.authority_events e where e.authority_id=a.id) as history
            from rt_reviews.management_authority a join public.building_identifiers b
            on b.building_id=a.building_id and b.identifier_type='bin'
            join rt_auth."user" u on u.id=a.account_id
            where a.account_id<>acting_staff and rt_reviews.staff_building_allowed(acting_staff,a.building_id)
            order by (a.status='pending') desc,a.id limit 21 offset (page_number-1)*20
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

create or replace function rt_reviews.assert_staff_case_scope(session_id text, target uuid, kind text) returns void
language plpgsql security definer set search_path=pg_catalog as $$
declare
    employee text;
    building uuid;
begin
    if kind='authority' then
        employee := rt_reviews.authority_employee(session_id);
        perform rt_reviews.lock_staff_affiliation(employee);
        select building_id into building from rt_reviews.management_authority where id=target and account_id<>employee;
        if not found then raise exception 'Authority changed or unavailable' using errcode='RT011'; end if;
        perform rt_reviews.assert_staff_building(employee,building);
        return;
    end if;
    employee := rt_reviews.moderator(session_id);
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

create or replace function rt_reviews.queue_metrics(session_id text, area text)
returns table(metric text, total bigint, oldest_at timestamptz, undated bigint, observed_at timestamptz)
language plpgsql security definer set search_path=pg_catalog as $$
declare employee text;
begin
    if area='authority' then
        employee := rt_reviews.authority_employee(session_id);
        perform rt_reviews.lock_staff_affiliation(employee);
        return query select 'authority'::text,count(*),min(a.requested_at),count(*)-count(a.requested_at),statement_timestamp()
        from rt_reviews.management_authority a
        join public.building_identifiers b on b.building_id=a.building_id and b.identifier_type='bin'
        join rt_auth."user" u on u.id=a.account_id
        where a.status='pending' and a.account_id<>employee and rt_reviews.staff_building_allowed(employee,a.building_id);
        return;
    end if;
    if area is distinct from 'moderation' then raise exception 'Invalid metrics area' using errcode='22023'; end if;
    employee := rt_reviews.moderator(session_id);

    return query
    select 'reviews'::text,count(*),min(v.submitted_at),0::bigint,statement_timestamp()
    from rt_reviews.revisions v join rt_reviews.reviews r on r.id=v.review_id
    join rt_residency.claims c on c.id=r.claim_id
    where v.submitted_at is not null and r.author_id<>employee
      and rt_reviews.staff_building_allowed(employee,r.building_id) and c.status='verified'
      and not exists (select from rt_reviews.moderation_decisions d where d.revision_id=v.id)
      and not exists (select from rt_reviews.publication_actions a where a.review_id=r.id and a.cutoff_number>=v.revision_number)
      and not exists (select from rt_reviews.publications newer join rt_reviews.revisions n on n.id=newer.revision_id
                      where newer.review_id=r.id and n.revision_number>v.revision_number)
    union all
    select 'reports',count(*),min(f.submitted_at),0::bigint,statement_timestamp()
    from rt_reviews.feedback_reports f
    left join rt_reviews.revisions v on v.id=f.review_revision
    left join rt_reviews.response_revisions rv on rv.id=f.response_revision
    join rt_reviews.reviews r on r.id=coalesce(v.review_id,rv.review_id)
    join public.building_identifiers b on b.building_id=r.building_id and b.identifier_type='bin'
    left join rt_reviews.management_authority grantor on grantor.id=rv.authority_id
    where rt_reviews.staff_building_allowed(employee,r.building_id)
      and f.reporter<>employee and r.author_id<>employee and grantor.account_id is distinct from employee
      and not exists (select from rt_reviews.report_decisions d where d.report_id=f.id)
    union all
    select 'appeals',count(*),min(a.submitted_at),0::bigint,statement_timestamp()
    from rt_reviews.review_appeals a join rt_reviews.revisions v on v.id=a.review_revision
    join rt_reviews.reviews r on r.id=v.review_id
    join public.building_identifiers b on b.building_id=r.building_id and b.identifier_type='bin'
    where rt_reviews.appeal_allowed(employee,r.id)
      and not exists (select from rt_reviews.appeal_decisions d where d.appeal_id=a.id)
    union all
    select 'responses',count(*),min(v.submitted_at),0::bigint,statement_timestamp()
    from rt_reviews.response_revisions v join rt_reviews.revisions parent on parent.id=v.review_revision
    join rt_reviews.management_authority a on a.id=v.authority_id
    join rt_reviews.reviews r on r.id=v.review_id
    join public.building_identifiers b on b.building_id=v.building_id and b.identifier_type='bin'
    where rt_reviews.staff_building_allowed(employee,r.building_id) and a.account_id<>employee and r.author_id<>employee
      and not exists (select from rt_reviews.response_decisions d where d.revision_id=v.id)
      and not exists (select from rt_reviews.response_removals removal where removal.revision_id=v.id);
end;
$$;

commit;
