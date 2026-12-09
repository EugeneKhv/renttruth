begin;

-- Old requests have no reliable creation timestamp.
alter table rt_reviews.management_authority add column requested_at timestamptz;
alter table rt_reviews.management_authority alter column requested_at set default clock_timestamp();

create function rt_reviews.appeal_allowed(staff text, target uuid) returns boolean
language sql stable set search_path=pg_catalog as $$
    select exists (select from rt_reviews.reviews r where r.id=target and r.author_id<>staff
        and rt_reviews.staff_building_allowed(staff,r.building_id))
        and not exists (select from rt_reviews.moderation_decisions d where d.review_id=target and d.moderator_id=staff)
        and not exists (select from rt_reviews.publication_actions a where a.review_id=target and a.actor_id=staff)
$$;

create or replace function rt_reviews.can_review_appeal(session_id text, target uuid) returns boolean
language plpgsql security definer set search_path=pg_catalog as $$
declare staff text := rt_reviews.moderator(session_id);
begin
    return rt_reviews.appeal_allowed(staff,target);
end;
$$;

create function rt_reviews.queue_metrics(session_id text, area text)
returns table(metric text, total bigint, oldest_at timestamptz, undated bigint, observed_at timestamptz)
language plpgsql security definer set search_path=pg_catalog as $$
declare employee text;
begin
    if area='authority' then
        employee := rt_reviews.authority_employee(session_id);
        return query select 'authority'::text,count(*),min(a.requested_at),count(*)-count(a.requested_at),statement_timestamp()
        from rt_reviews.management_authority a
        join public.building_identifiers b on b.building_id=a.building_id and b.identifier_type='bin'
        join rt_auth."user" u on u.id=a.account_id
        where a.status='pending' and a.account_id<>employee;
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

create function rt_residency.distribution_metrics(session_id text)
returns table(metric text, total bigint, oldest_at timestamptz, undated bigint, observed_at timestamptz)
language plpgsql security definer set search_path=pg_catalog as $$
begin
    perform rt_residency.lock_access(false);
    perform rt_residency.session_dispatcher(session_id);
    return query select metrics.key,coalesce(q.total,0),q.oldest,0::bigint,statement_timestamp()
    from (values ('unassigned'),('assigned')) metrics(key)
    left join (
        select case when a.case_id is null then 'unassigned' else 'assigned' end as key, count(*) as total,
            min(c.opened_at) filter (where c.workflow_stage='submitted') as oldest
        from rt_residency.cases c left join rt_access.residency_assignments a on a.case_id=c.id
        where c.workflow_stage in ('submitted','needs_more','approved','suspended')
          and not exists (select from rt_residency.cases newer where newer.claim_id=c.claim_id
            and (newer.opened_at,newer.id)>(c.opened_at,c.id))
        group by 1
    ) q on q.key=metrics.key;
end;
$$;

create function rt_residency.my_assignment_metrics(session_id text)
returns table(metric text, total bigint, oldest_at timestamptz, undated bigint, observed_at timestamptz)
language plpgsql security definer set search_path=pg_catalog as $$
declare employee text;
begin
    perform rt_residency.lock_access(false);
    employee := rt_residency.reviewer(session_id);
    return query select 'my_assigned'::text,count(*),min(q.opened_at) filter (where q.workflow_stage='submitted'),
        0::bigint,statement_timestamp()
    from (
        select c.opened_at,c.workflow_stage
        from rt_access.residency_assignments a join rt_residency.cases c on c.id=a.case_id
        where a.user_id=employee and c.workflow_stage<>'draft' and rt_residency.is_assigned(c.id,employee)
        order by c.opened_at desc,c.id limit 100
    ) q
    where q.workflow_stage in ('submitted','needs_more','approved','suspended');
end;
$$;

revoke all on function rt_reviews.appeal_allowed(text,uuid),rt_reviews.queue_metrics(text,text),
    rt_residency.distribution_metrics(text),rt_residency.my_assignment_metrics(text) from public;
grant execute on function rt_reviews.queue_metrics(text,text) to renttruth_review_moderator;
grant execute on function rt_residency.distribution_metrics(text) to renttruth_staff_console;
grant execute on function rt_residency.my_assignment_metrics(text) to renttruth_residency_verifier;

commit;
