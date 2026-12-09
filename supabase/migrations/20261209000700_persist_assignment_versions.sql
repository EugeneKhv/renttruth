begin;

-- Store the version independently of the optional assignment row.
create table rt_residency.assignment_versions (
    case_id uuid primary key references rt_residency.cases(id) on delete cascade,
    revision uuid not null default gen_random_uuid()
);
insert into rt_residency.assignment_versions(case_id,revision)
select c.id,coalesce(a.revision,gen_random_uuid()) from rt_residency.cases c
left join rt_access.residency_assignments a on a.case_id=c.id;

create function rt_residency.create_assignment_version() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
    insert into rt_residency.assignment_versions(case_id) values(new.id);
    return null;
end;
$$;

create function rt_residency.advance_assignment_version() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
    if tg_op='DELETE' or (tg_op='UPDATE' and old.case_id<>new.case_id) then
        update rt_residency.assignment_versions set revision=gen_random_uuid() where case_id=old.case_id;
    end if;
    if tg_op<>'DELETE' then
        update rt_residency.assignment_versions set revision=gen_random_uuid() where case_id=new.case_id;
    end if;
    return null;
end;
$$;

create trigger create_assignment_version after insert on rt_residency.cases
for each row execute function rt_residency.create_assignment_version();
create trigger advance_assignment_version after insert or update or delete on rt_access.residency_assignments
for each row execute function rt_residency.advance_assignment_version();

drop function rt_residency.change_web_assignment(text,uuid,text,uuid,text);
drop function rt_residency.assignment_queue(text,text,text,text,integer);
drop function rt_residency.assignment_status(uuid);
drop function rt_residency.assign_application(uuid,text,text,text);
drop function rt_residency.revoke_assignment(uuid,text,text);

create function rt_residency.require_assignment_version(target uuid, expected_revision uuid) returns text
language plpgsql set search_path=pg_catalog as $$
declare
    current_reviewer text;
    current_revision uuid;
begin
    -- The shared write path checks the reviewer again under row locks, covering
    -- concurrent removals during account restrictions and erasure.
    select a.user_id,v.revision into current_reviewer,current_revision
    from rt_residency.assignment_versions v
    left join rt_access.residency_assignments a on a.case_id=v.case_id where v.case_id=target;
    if current_revision is null or current_revision is distinct from expected_revision then
        raise exception 'Assignment changed' using errcode='RT015';
    end if;
    return current_reviewer;
end;
$$;

create function rt_residency.assignment_status(target uuid) returns table(reviewer text,revision uuid)
language plpgsql security definer set search_path=pg_catalog as $$
begin
    perform rt_residency.lock_access(false);
    perform rt_residency.dispatcher();
    return query select a.user_id,v.revision from rt_residency.assignment_versions v
    join rt_residency.cases c on c.id=v.case_id
    left join rt_access.residency_assignments a on a.case_id=v.case_id
    where v.case_id=target and (
        a.case_id is not null or (c.workflow_stage in ('submitted','needs_more','approved','suspended')
          and not exists (select from rt_residency.cases newer where newer.claim_id=c.claim_id
            and (newer.opened_at,newer.id)>(c.opened_at,c.id)))
    );
end;
$$;

create function rt_residency.assign_application(target uuid, reviewer text, expected_reviewer text, expected_revision uuid, reason text)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare employee text;
begin
    perform rt_residency.lock_access(true);
    employee := rt_residency.dispatcher();
    if expected_reviewer is distinct from rt_residency.require_assignment_version(target,expected_revision) then
        raise exception 'Assignment changed' using errcode='RT015';
    end if;
    perform rt_residency.write_assignment(employee,target,reviewer,expected_reviewer,reason,null);
end;
$$;

create function rt_residency.revoke_assignment(target uuid, expected_reviewer text, expected_revision uuid, reason text)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare employee text;
begin
    perform rt_residency.lock_access(true);
    employee := rt_residency.dispatcher();
    if expected_reviewer is distinct from rt_residency.require_assignment_version(target,expected_revision) then
        raise exception 'Assignment changed' using errcode='RT015';
    end if;
    perform rt_residency.remove_assignment(employee,target,expected_reviewer,reason,null);
end;
$$;

create function rt_residency.change_web_assignment(session_id text, target uuid, reviewer text, expected_revision uuid, reason text)
returns text language plpgsql security definer set search_path=pg_catalog as $$
declare
    employee text;
    current_reviewer text;
begin
    perform rt_residency.lock_access(true);
    employee := rt_residency.session_dispatcher(session_id);
    perform rt_residency.require_assignment_reauth(session_id);
    current_reviewer := rt_residency.require_assignment_version(target,expected_revision);
    if reviewer = current_reviewer then
        raise exception 'Choose a different reviewer' using errcode='22023';
    end if;
    if reviewer is null then
        perform rt_residency.remove_assignment(employee,target,current_reviewer,reason,session_id);
        return 'unassigned';
    else
        perform rt_residency.write_assignment(employee,target,reviewer,current_reviewer,reason,session_id);
        return case when current_reviewer is null then 'assigned' else 'reassigned' end;
    end if;
end;
$$;

create function rt_residency.assignment_queue(session_id text, selection text, kind_filter text, stage_filter text, page_number integer)
returns table(case_id uuid, bin text, address text, kind text, stage text, opened_at timestamptz, age_days integer,
    revision uuid, assigned boolean, reviewer_email text, candidates jsonb)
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
        select c.id,r.building_id,c.kind,c.workflow_stage,c.opened_at,v.revision,a.user_id
        from rt_residency.cases c join rt_residency.claims r on r.id=c.claim_id
        join rt_residency.assignment_versions v on v.case_id=c.id
        left join rt_access.residency_assignments a on a.case_id=c.id
        where c.workflow_stage in ('submitted','needs_more','approved','suspended')
          and (($2='assigned')=(a.case_id is not null))
          and ($3='any' or c.kind=$3) and ($4='any' or c.workflow_stage=$4)
          and not exists (select from rt_residency.cases newer where newer.claim_id=c.claim_id
            and (newer.opened_at,newer.id)>(c.opened_at,c.id))
        order by c.opened_at,c.id limit 21 offset (page_number-1)*20
    )
    select q.id,b.identifier_value,addr.address,q.kind,q.workflow_stage,q.opened_at,
        greatest(0,floor(extract(epoch from (statement_timestamp()-q.opened_at))/86400))::integer,q.revision,q.user_id is not null,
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

create or replace function rt_access.replay_recovery(events jsonb,snapshot_at timestamptz) returns void
language plpgsql security definer set search_path=pg_catalog as $$
begin
    perform rt_residency.lock_access(true);
    perform rt_access.replay_staff_access_recovery(events,snapshot_at);
    update rt_residency.assignment_versions set revision=gen_random_uuid();
    delete from rt_monitor.observations;
end;
$$;

revoke all on function rt_residency.create_assignment_version(),rt_residency.advance_assignment_version(),
    rt_residency.require_assignment_version(uuid,uuid),rt_residency.assignment_status(uuid),
    rt_residency.assign_application(uuid,text,text,uuid,text),rt_residency.revoke_assignment(uuid,text,uuid,text),
    rt_residency.change_web_assignment(text,uuid,text,uuid,text),
    rt_residency.assignment_queue(text,text,text,text,integer) from public;
grant execute on function rt_residency.change_web_assignment(text,uuid,text,uuid,text),
    rt_residency.assignment_queue(text,text,text,text,integer) to renttruth_staff_console;
grant execute on function rt_residency.assignment_status(uuid),rt_residency.assign_application(uuid,text,text,uuid,text),
    rt_residency.revoke_assignment(uuid,text,uuid,text) to renttruth_residency_dispatcher;

commit;
