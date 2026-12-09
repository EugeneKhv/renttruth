begin;

alter table rt_access.role_permissions drop constraint role_permissions_permission_check;
alter table rt_access.role_permissions add check (permission in (
    'moderation.queue','accounts.manage','security.audit.read','staff.directory.read'
));
insert into rt_access.role_permissions values ('admin','staff.directory.read');

create role renttruth_staff_console nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
grant usage on schema rt_access, rt_residency to renttruth_staff_console;

alter table rt_access.session_assurance add column assignment_reauth_at timestamptz;
alter table rt_access.residency_assignments add column revision uuid not null default gen_random_uuid();

create function rt_residency.session_dispatcher(session_id text) returns text
language plpgsql set search_path=pg_catalog as $$
declare employee text := rt_reviews.actor(session_id,true);
begin
    perform 1 from rt_access.residency_permissions where user_id=employee and permission='residency.assign' for share;
    if not found then raise exception 'Distribution unavailable' using errcode='42501'; end if;
    return employee;
end;
$$;

create function rt_access.record_assignment_reauth(session_id text) returns boolean
language plpgsql security definer set search_path=pg_catalog as $$
declare employee text;
begin
    perform rt_residency.lock_access(false);
    begin
        employee := rt_residency.session_dispatcher(session_id);
    exception when insufficient_privilege then
        return false;
    end;
    update rt_access.session_assurance a set assignment_reauth_at=clock_timestamp()
    where a.session_id=$1 and a.method='totp';
    if not found then return false; end if;
    insert into rt_access.security_events(actor_source,target_user_id,action)
    values ('account',employee,'staff-reauth');
    return true;
end;
$$;

create function rt_residency.require_assignment_reauth(session_id text) returns void
language plpgsql set search_path=pg_catalog as $$
begin
    if not exists (
        select from rt_access.session_assurance a join rt_auth.session s on s.id=a.session_id
        where a.session_id=$1 and a.method='totp'
          and a.assignment_reauth_at > clock_timestamp()-interval '5 minutes'
          and s."expiresAt" > clock_timestamp() and s."createdAt" > clock_timestamp()-interval '8 hours'
    ) then raise exception 'Confirm your identity again' using errcode='RT016'; end if;
end;
$$;

create function rt_access.staff_directory(session_id text, role_filter text, status_filter text, page_number integer)
returns table(email text, role text, status text, totp boolean, permissions text[])
language plpgsql security definer set search_path=pg_catalog as $$
declare employee text := rt_reviews.actor(session_id,true);
begin
    perform 1 from rt_access.principals p join rt_access.role_permissions rp on rp.role=p.role
    where p.user_id=employee and rp.permission='staff.directory.read' for share of rp;
    if not found then raise exception 'Staff directory unavailable' using errcode='42501'; end if;
    if role_filter not in ('any','admin','moderator') or status_filter not in ('any','active','blocked')
        or page_number not between 1 and 10000 or role_filter is null or status_filter is null or page_number is null
    then raise exception 'Invalid directory filter' using errcode='22023'; end if;
    return query select u.email,p.role,p.status,coalesce(u."twoFactorEnabled",false) and exists (
        select from rt_auth."twoFactor" f where f."userId"=p.user_id and f.verified
    ), array(select g.permission from rt_access.residency_permissions g where g.user_id=p.user_id order by g.permission)
    from rt_access.principals p join rt_auth."user" u on u.id=p.user_id
    where p.role in ('admin','moderator') and ($2='any' or p.role=$2) and ($3='any' or p.status=$3)
    order by u.email,p.user_id limit 21 offset (page_number-1)*20;
end;
$$;

-- Both the operator and the web entry points use the same eligibility and write rules.

create function rt_residency.eligible_reviewers(target uuid)
returns table(id text,email text) language sql stable set search_path=pg_catalog as $$
    select u.id,u.email from rt_access.residency_permissions g
    join rt_access.principals p on p.user_id=g.user_id join rt_auth."user" u on u.id=p.user_id
    where g.permission='residency.verify' and p.status='active' and p.role in ('admin','moderator')
      and u."emailVerified" and u."twoFactorEnabled" and rt_residency.reviewer_allowed(target,u.id)
$$;

create function rt_residency.write_assignment(actor text, target uuid, reviewer text, expected_reviewer text, reason text, reauth_session text) returns void
language plpgsql set search_path = pg_catalog as $$
declare
    assignee text;
    previous text;
begin
    if reason is null or reason not in ('operator','workload','conflict') then
        raise exception 'Invalid assignment reason' using errcode = '22023';
    end if;
    select p.user_id into assignee from rt_auth."user" u
    join rt_access.principals p on p.user_id = u.id
    join rt_access.residency_permissions g on g.user_id = p.user_id and g.permission = 'residency.verify'
    where (u.id = reviewer or u.email = lower(btrim(reviewer))) and p.user_id <> actor
      and p.status = 'active' and p.role in ('admin','moderator') and u."emailVerified" and u."twoFactorEnabled"
    order by (u.id = reviewer) desc limit 1 for share of p,u,g;
    if assignee is null then raise exception 'Reviewer unavailable' using errcode = '42501'; end if;
    perform rt_reviews.lock_staff_affiliation(assignee);
    perform 1 from rt_residency.cases c
    where c.id = target and c.workflow_stage in ('submitted','needs_more','approved','suspended')
      and not exists (select from rt_residency.cases newer where newer.claim_id = c.claim_id
        and (newer.opened_at,newer.id) > (c.opened_at,c.id))
    for update;
    if not found or not rt_residency.reviewer_allowed(target, assignee) then
        raise exception 'Reviewer unavailable for case' using errcode = '42501';
    end if;
    select user_id into previous from rt_access.residency_assignments where case_id = target for update;
    if previous is distinct from expected_reviewer then raise exception 'Assignment changed' using errcode = 'RT015'; end if;
    if reauth_session is not null then perform rt_residency.require_assignment_reauth(reauth_session); end if;
    if previous = assignee then return; end if;
    insert into rt_access.residency_assignments(case_id,user_id) values(target,assignee)
    on conflict (case_id) do update set user_id = excluded.user_id, revision = gen_random_uuid();
    insert into rt_access.residency_audit(action,reason,result,actor_id,reviewer_id,prior_reviewer_id,case_id)
    values (case when previous is null then 'assign' else 'reassign' end, reason,'applied',actor,assignee,previous,target);
end;
$$;

create function rt_residency.remove_assignment(actor text, target uuid, expected_reviewer text, reason text, reauth_session text) returns void
language plpgsql set search_path = pg_catalog as $$
begin
    if reason is null or reason not in ('operator','workload','conflict') then
        raise exception 'Invalid revocation reason' using errcode = '22023';
    end if;
    perform 1 from rt_residency.cases where id = target for update;
    if reauth_session is not null then perform rt_residency.require_assignment_reauth(reauth_session); end if;
    delete from rt_access.residency_assignments where case_id = target and user_id = expected_reviewer;
    if not found then raise exception 'Assignment changed' using errcode = 'RT015'; end if;
    insert into rt_access.residency_audit(action,reason,result,actor_id,prior_reviewer_id,case_id)
    values ('unassign',reason,'applied',actor,expected_reviewer,target);
end;
$$;

create or replace function rt_residency.assign_application(target uuid, reviewer text, expected_reviewer text, reason text)
returns void language plpgsql security definer set search_path=pg_catalog as $$
begin
    perform rt_residency.lock_access(true);
    perform rt_residency.write_assignment(rt_residency.dispatcher(),target,reviewer,expected_reviewer,reason,null);
end;
$$;

create or replace function rt_residency.revoke_assignment(target uuid, expected_reviewer text, reason text)
returns void language plpgsql security definer set search_path=pg_catalog as $$
begin
    perform rt_residency.lock_access(true);
    perform rt_residency.remove_assignment(rt_residency.dispatcher(),target,expected_reviewer,reason,null);
end;
$$;

create function rt_residency.change_web_assignment(session_id text, target uuid, reviewer text, expected_revision uuid, reason text)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare
    employee text;
    current_assignment rt_access.residency_assignments%rowtype;
begin
    perform rt_residency.lock_access(true);
    employee := rt_residency.session_dispatcher(session_id);
    perform rt_residency.require_assignment_reauth(session_id);
    -- The shared residency barrier freezes assignment writes. The case and the
    -- current reviewer are rechecked by the common writer after its row locks.
    select * into current_assignment from rt_access.residency_assignments a where a.case_id=target;
    if current_assignment.revision is distinct from expected_revision then
        raise exception 'Assignment changed' using errcode='RT015';
    end if;
    if reviewer = current_assignment.user_id then
        raise exception 'Choose a different reviewer' using errcode='22023';
    end if;
    if reviewer is null then
        perform rt_residency.remove_assignment(employee,target,current_assignment.user_id,reason,session_id);
    else
        perform rt_residency.write_assignment(employee,target,reviewer,current_assignment.user_id,reason,session_id);
    end if;
end;
$$;

create function rt_residency.assignment_queue(session_id text, selection text, kind_filter text, stage_filter text, page_number integer)
returns table(case_id uuid, bin text, address text, kind text, stage text, opened_at timestamptz, age_days integer,
    revision uuid, reviewer_email text, candidates jsonb)
language plpgsql security definer set search_path=pg_catalog as $$
declare employee text;
begin
    perform rt_residency.lock_access(false);
    employee := rt_residency.session_dispatcher(session_id);
    if selection not in ('assigned','unassigned') or kind_filter not in ('any','initial','appeal')
      or stage_filter not in ('any','submitted','needs_more','approved','suspended')
      or page_number not between 1 and 10000 or selection is null or kind_filter is null
      or stage_filter is null or page_number is null
    then raise exception 'Invalid queue filter' using errcode='22023'; end if;

    return query with page as (
        select c.id,r.building_id,c.kind,c.workflow_stage,c.opened_at,a.revision,a.user_id
        from rt_residency.cases c join rt_residency.claims r on r.id=c.claim_id
        left join rt_access.residency_assignments a on a.case_id=c.id
        where c.workflow_stage in ('submitted','needs_more','approved','suspended')
          and (($2='assigned')=(a.case_id is not null))
          and ($3='any' or c.kind=$3) and ($4='any' or c.workflow_stage=$4)
          and not exists (select from rt_residency.cases newer where newer.claim_id=c.claim_id
            and (newer.opened_at,newer.id)>(c.opened_at,c.id))
        order by c.opened_at,c.id limit 21 offset (page_number-1)*20
    )
    select q.id,b.identifier_value,addr.address,q.kind,q.workflow_stage,q.opened_at,
        greatest(0,floor(extract(epoch from (statement_timestamp()-q.opened_at))/86400))::integer,q.revision,
        reviewers.current_email,coalesce(reviewers.choices,'[]'::jsonb)
    from page q
    left join public.building_identifiers b on b.building_id=q.building_id and b.identifier_type='bin'
    left join lateral (
        select concat_ws(' ',a.house_number,a.street_name) as address from public.building_addresses a
        where a.building_id=q.building_id order by a.is_primary desc,a.id limit 1
    ) addr on true
    cross join lateral (
        select max(s.email) filter (where s.id=q.user_id) as current_email,
            jsonb_agg(jsonb_build_object('id',s.id,'email',s.email) order by s.email,s.id)
                filter (where s.id<>employee and s.id is distinct from q.user_id) as choices
        from rt_residency.eligible_reviewers(q.id) s
    ) reviewers
    order by q.opened_at,q.id;
end;
$$;

create function rt_residency.assignment_history(session_id text, action_filter text, page_number integer)
returns table(occurred_at timestamptz, action text, reason text, case_id uuid, bin text, actor_email text,
    reviewer_email text, prior_reviewer_email text)
language plpgsql security definer set search_path=pg_catalog as $$
begin
    perform rt_residency.lock_access(false);
    perform rt_residency.session_dispatcher(session_id);
    if action_filter not in ('any','assign','reassign','unassign','recuse') or page_number not between 1 and 10000
        or action_filter is null or page_number is null
    then raise exception 'Invalid history filter' using errcode='22023'; end if;

    return query with recent as (
        select a.* from rt_access.residency_audit a where a.action in ('assign','reassign','unassign','recuse')
          and ($2='any' or a.action=$2) and a.occurred_at>=clock_timestamp()-interval '90 days'
        order by a.occurred_at desc,a.id desc limit 21 offset (page_number-1)*20
    )
    select a.occurred_at,a.action,a.reason,a.case_id,b.identifier_value,actor.email,reviewer.email,prior.email
    from recent a
    left join rt_residency.cases c on c.id=a.case_id left join rt_residency.claims r on r.id=c.claim_id
    left join public.building_identifiers b on b.building_id=r.building_id and b.identifier_type='bin'
    left join rt_access.principals p_actor on p_actor.user_id=a.actor_id and p_actor.role in ('admin','moderator')
    left join rt_auth."user" actor on actor.id=p_actor.user_id
    left join rt_access.principals p_reviewer on p_reviewer.user_id=a.reviewer_id and p_reviewer.role in ('admin','moderator')
    left join rt_auth."user" reviewer on reviewer.id=p_reviewer.user_id
    left join rt_access.principals p_prior on p_prior.user_id=a.prior_reviewer_id and p_prior.role in ('admin','moderator')
    left join rt_auth."user" prior on prior.id=p_prior.user_id
    order by a.occurred_at desc,a.id desc;
end;
$$;

revoke all on function rt_access.record_assignment_reauth(text),rt_access.staff_directory(text,text,text,integer),
    rt_residency.session_dispatcher(text),rt_residency.require_assignment_reauth(text),rt_residency.eligible_reviewers(uuid),
    rt_residency.write_assignment(text,uuid,text,text,text,text),rt_residency.remove_assignment(text,uuid,text,text,text),
    rt_residency.change_web_assignment(text,uuid,text,uuid,text),rt_residency.assignment_queue(text,text,text,text,integer),
    rt_residency.assignment_history(text,text,integer) from public;

grant execute on function rt_access.record_assignment_reauth(text) to renttruth_auth_runtime;
grant execute on function rt_access.staff_directory(text,text,text,integer),
    rt_residency.change_web_assignment(text,uuid,text,uuid,text),
    rt_residency.assignment_queue(text,text,text,text,integer),rt_residency.assignment_history(text,text,integer)
    to renttruth_staff_console;

commit;
