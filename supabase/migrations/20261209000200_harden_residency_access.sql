begin;

create role renttruth_residency_dispatcher nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
create role renttruth_residency_auditor nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;

create table rt_access.residency_permissions (
    user_id text not null references rt_access.principals(user_id) on delete cascade,
    permission text not null check (permission in ('residency.verify','residency.assign')),
    primary key (user_id, permission)
);

-- An owner binds each dedicated database login to its individual staff identity.
create table rt_access.residency_operator_logins (
    login regrole primary key,
    user_id text not null unique references rt_access.principals(user_id) on delete cascade
);

create table rt_residency.recusals (
    case_id uuid not null references rt_residency.cases(id) on delete cascade,
    reviewer_id text not null references rt_access.principals(user_id) on delete cascade,
    primary key (case_id, reviewer_id)
);

create table rt_access.residency_audit (
    id bigint generated always as identity primary key,
    occurred_at timestamptz not null default clock_timestamp(),
    action text not null check (action in ('grant','revoke','assign','reassign','unassign','recuse','document')),
    reason text not null check (reason in ('operator','account_restricted','migration',
        'recovery','workload','conflict','access_revoked','personal','business','authorized','unavailable',
        'file_operations_disabled','storage_unavailable')),
    result text not null check (result in ('applied','issued','denied')),
    capability text check (capability in ('residency.verify','residency.assign')),
    actor_id text references rt_access.principals(user_id) on delete set null,
    reviewer_id text references rt_access.principals(user_id) on delete set null,
    prior_reviewer_id text references rt_access.principals(user_id) on delete set null,
    case_id uuid references rt_residency.cases(id) on delete set null,
    document_id uuid references rt_evidence.documents(id) on delete set null,
    check ((action in ('grant','revoke')) = (capability is not null)),
    check ((action = 'document') = (result in ('issued','denied')))
);
create index residency_audit_time_idx on rt_access.residency_audit(occurred_at, id);
create index residency_audit_actor_idx on rt_access.residency_audit(actor_id);
create index residency_audit_reviewer_idx on rt_access.residency_audit(reviewer_id);
create index residency_audit_prior_idx on rt_access.residency_audit(prior_reviewer_id);
create index residency_audit_case_idx on rt_access.residency_audit(case_id);
create index residency_audit_document_idx on rt_access.residency_audit(document_id);

-- A legacy assignment never authorizes access merely because its reviewer later receives a grant.
insert into rt_access.residency_audit(action, reason, result, prior_reviewer_id, case_id)
select 'unassign', 'migration', 'applied', user_id, case_id from rt_access.residency_assignments;
delete from rt_access.residency_assignments;
create unique index residency_assignment_one_reviewer_idx on rt_access.residency_assignments(case_id);

grant select on rt_access.residency_permissions to renttruth_auth_runtime;
grant usage on schema rt_access to renttruth_residency_auditor;
grant select on rt_access.residency_audit to renttruth_residency_auditor;
grant usage on schema rt_residency to renttruth_residency_dispatcher;

-- Assignment and capability mutations serialize with staff reads and decisions.
create function rt_residency.lock_access(exclusive boolean) returns void
language plpgsql set search_path = pg_catalog as $$
begin
    if exclusive then
        perform pg_advisory_xact_lock(hashtextextended('renttruth.residency.access', 0));
    else
        perform pg_advisory_xact_lock_shared(hashtextextended('renttruth.residency.access', 0));
    end if;
end;
$$;

create function rt_access.residency_operator() returns text
language sql set search_path = pg_catalog as $$
    select p.user_id from rt_access.residency_operator_logins l
    join rt_access.principals p on p.user_id = l.user_id
    join rt_auth."user" u on u.id = p.user_id
    where l.login = to_regrole(quote_ident(session_user)) and p.role in ('admin','moderator') and p.status = 'active'
      and u."emailVerified" and u."twoFactorEnabled"
    for share of p, u, l
$$;

create function rt_access.operator_residency_permission(target_email text, capability text, enabled boolean) returns void
language plpgsql security definer set search_path = pg_catalog as $$
declare
    actor text;
    subject text;
    removed record;
begin
    perform rt_residency.lock_access(true);
    actor := rt_access.residency_operator();
    if capability is null or capability not in ('residency.verify','residency.assign') or enabled is null then
        raise exception 'Invalid capability' using errcode = '22023';
    end if;
    select p.user_id into subject from rt_access.principals p join rt_auth."user" u on u.id = p.user_id
    where u.email = lower(btrim(target_email))
      and (not enabled or (p.role in ('admin','moderator') and p.status = 'active' and u."emailVerified" and u."twoFactorEnabled"))
    for update of p;
    if actor is null or subject is null or subject = actor then
        raise exception 'Capability change unavailable' using errcode = '42501';
    end if;
    if enabled then
        insert into rt_access.residency_permissions values (subject, capability) on conflict do nothing;
    else
        delete from rt_access.residency_permissions where user_id = subject and permission = capability;
    end if;
    if not found then return; end if;
    insert into rt_access.residency_audit(action, reason, result, capability, actor_id, reviewer_id)
    values (case when enabled then 'grant' else 'revoke' end, 'operator', 'applied', capability, actor, subject);
    if not enabled and capability = 'residency.verify' then
        for removed in delete from rt_access.residency_assignments where user_id = subject returning case_id loop
            insert into rt_access.residency_audit(action, reason, result, actor_id, prior_reviewer_id, case_id)
            values ('unassign', 'access_revoked', 'applied', actor, subject, removed.case_id);
        end loop;
    end if;
end;
$$;

-- Demotion and blocking cannot leave dormant grants that reappear after reinstatement.
create function rt_access.restrict_residency() returns trigger
language plpgsql security definer set search_path = pg_catalog as $$
declare
    removed record;
begin
    if new.role = 'user' or new.status = 'blocked' then
        for removed in delete from rt_access.residency_permissions where user_id = new.user_id returning permission loop
            insert into rt_access.residency_audit(action, reason, result, capability, reviewer_id)
            values ('revoke', 'account_restricted', 'applied', removed.permission, new.user_id);
        end loop;
        for removed in delete from rt_access.residency_assignments where user_id = new.user_id returning case_id loop
            insert into rt_access.residency_audit(action, reason, result, prior_reviewer_id, case_id)
            values ('unassign', 'account_restricted', 'applied', new.user_id, removed.case_id);
        end loop;
    end if;
    return new;
end;
$$;
create trigger restrict_residency after update of role, status on rt_access.principals
for each row when (old.role is distinct from new.role or old.status is distinct from new.status)
execute function rt_access.restrict_residency();

create function rt_residency.reviewer(session_id text) returns text
language plpgsql set search_path = pg_catalog as $$
declare
    employee text := rt_reviews.actor(session_id, true);
begin
    perform 1 from rt_access.residency_permissions
    where user_id = employee and permission = 'residency.verify' for share;
    if not found then raise exception 'Verification unavailable' using errcode = '42501'; end if;
    perform rt_reviews.lock_staff_affiliation(employee);
    return employee;
end;
$$;

create function rt_residency.reviewer_allowed(target uuid, employee text) returns boolean
language sql stable set search_path = pg_catalog as $$
    select exists (
        select from rt_residency.cases c join rt_residency.claims r on r.id = c.claim_id
        where c.id = target and r.account_id <> employee
          and rt_reviews.staff_building_allowed(employee, r.building_id)
          and not exists (select from rt_residency.recusals x join rt_residency.cases prior on prior.id = x.case_id
            where x.reviewer_id = employee and prior.claim_id = c.claim_id)
          and not exists (select from rt_residency.workflow_events e join rt_residency.cases prior on prior.id = e.case_id
            where c.kind = 'appeal' and prior.claim_id = c.claim_id and prior.id <> c.id and e.reviewer_id = employee)
          and not exists (select from rt_residency.case_decisions e join rt_residency.cases prior on prior.id = e.case_id
            where c.kind = 'appeal' and prior.claim_id = c.claim_id and prior.id <> c.id and e.verifier_id = employee)
    )
$$;

create or replace function rt_residency.is_assigned(target uuid, reviewer text) returns boolean
language sql stable set search_path = pg_catalog as $$
    select exists (select from rt_access.residency_assignments where case_id = target and user_id = reviewer)
        and rt_residency.reviewer_allowed(target, reviewer)
        and not exists (select from rt_residency.cases current_case join rt_residency.cases newer
          on newer.claim_id = current_case.claim_id and (newer.opened_at,newer.id) > (current_case.opened_at,current_case.id)
          where current_case.id = target)
$$;

create function rt_residency.dispatcher() returns text
language plpgsql set search_path = pg_catalog as $$
declare
    employee text := rt_access.residency_operator();
begin
    perform 1 from rt_access.residency_permissions where user_id = employee and permission = 'residency.assign' for share;
    if not found then raise exception 'Distribution unavailable' using errcode = '42501'; end if;
    return employee;
end;
$$;

drop function rt_residency.assign_application(uuid,text);
revoke execute on function rt_residency.pending_assignments() from renttruth_access_operator;
revoke execute on function rt_residency.decide_case(text,uuid,text,text,date) from renttruth_residency_verifier;

create function rt_residency.assign_application(target uuid, reviewer text, expected_reviewer text, reason text) returns void
language plpgsql security definer set search_path = pg_catalog as $$
declare
    actor text;
    assignee text;
    previous text;
begin
    perform rt_residency.lock_access(true);
    actor := rt_residency.dispatcher();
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
    if previous = assignee then return; end if;
    insert into rt_access.residency_assignments(case_id,user_id) values(target,assignee)
    on conflict (case_id) do update set user_id = excluded.user_id;
    insert into rt_access.residency_audit(action,reason,result,actor_id,reviewer_id,prior_reviewer_id,case_id)
    values (case when previous is null then 'assign' else 'reassign' end, reason,'applied',actor,assignee,previous,target);
end;
$$;

create function rt_residency.revoke_assignment(target uuid, expected_reviewer text, reason text) returns void
language plpgsql security definer set search_path = pg_catalog as $$
declare actor text;
begin
    perform rt_residency.lock_access(true);
    actor := rt_residency.dispatcher();
    if reason is null or reason not in ('operator','workload','conflict') then
        raise exception 'Invalid revocation reason' using errcode = '22023';
    end if;
    perform 1 from rt_residency.cases where id = target for update;
    delete from rt_access.residency_assignments where case_id = target and user_id = expected_reviewer;
    if not found then raise exception 'Assignment changed' using errcode = 'RT015'; end if;
    insert into rt_access.residency_audit(action,reason,result,actor_id,prior_reviewer_id,case_id)
    values ('unassign',reason,'applied',actor,expected_reviewer,target);
end;
$$;

create or replace function rt_residency.pending_assignments()
returns table(case_id uuid, bin text, kind text, opened_at timestamptz)
language plpgsql security definer set search_path = pg_catalog as $$
begin
    perform rt_residency.lock_access(false);
    perform rt_residency.dispatcher();
    return query select c.id,b.identifier_value,c.kind,c.opened_at from rt_residency.cases c
    join rt_residency.claims r on r.id = c.claim_id
    left join public.building_identifiers b on b.building_id = r.building_id and b.identifier_type = 'bin'
    where c.workflow_stage in ('submitted','needs_more','approved','suspended')
      and not exists (select from rt_residency.cases newer where newer.claim_id = c.claim_id
        and (newer.opened_at,newer.id) > (c.opened_at,c.id))
      and not exists (select from rt_access.residency_assignments a where a.case_id = c.id
        and rt_residency.reviewer_allowed(c.id,a.user_id))
    order by (c.workflow_stage = 'submitted') desc,c.opened_at,c.id limit 100;
end;
$$;

create function rt_residency.assignment_status(target uuid) returns text
language plpgsql security definer set search_path = pg_catalog as $$
begin
    perform rt_residency.lock_access(false);
    perform rt_residency.dispatcher();
    return (select user_id from rt_access.residency_assignments where case_id = target);
end;
$$;

create function rt_residency.recuse_application(session_id text, target uuid, reason text) returns void
language plpgsql security definer set search_path = pg_catalog as $$
declare employee text;
begin
    perform rt_residency.lock_access(true);
    employee := rt_residency.reviewer(session_id);
    if reason is null or reason not in ('personal','business') then
        raise exception 'Invalid recusal reason' using errcode = '22023';
    end if;
    perform 1 from rt_residency.cases where id = target for update;
    delete from rt_access.residency_assignments where case_id = target and user_id = employee;
    if not found then raise exception 'Case unavailable' using errcode = '42501'; end if;
    insert into rt_residency.recusals values (target, employee) on conflict do nothing;
    insert into rt_access.residency_audit(action,reason,result,actor_id,prior_reviewer_id,case_id)
    values ('recuse',reason,'applied',employee,employee,target);
end;
$$;

create or replace function rt_residency.appeal_application(session_id text, target uuid) returns uuid
language plpgsql security definer set search_path = pg_catalog as $$
declare
    author text;
    original rt_residency.cases%rowtype;
    appeal uuid;
begin
    perform rt_residency.lock_access(true);
    author := rt_reviews.actor(session_id, false);
    select c.* into original from rt_residency.cases c join rt_residency.claims r on r.id = c.claim_id
      where c.id = target and r.account_id = author and c.workflow_stage in ('refused','suspended','revoked')
      for update of c, r;
    if not found then raise exception 'Decision unavailable' using errcode = '42501'; end if;
    select id into appeal from rt_residency.cases where previous_case_id = target;
    if found then return appeal; end if;
    if exists (select from rt_residency.cases where claim_id = original.claim_id and closed_at is null) then
        raise exception 'Another check is open' using errcode = '22023';
    end if;
    insert into rt_residency.cases(claim_id,kind,workflow_stage,resident_kind,departure,document_kind,linkage,previous_case_id)
      values(original.claim_id,'appeal','submitted',original.resident_kind,original.departure,original.document_kind,original.linkage,target)
      returning id into appeal;
    return appeal;
end;
$$;

create or replace function rt_residency.review_application(session_id text, target uuid, decision text, reason_code text, corroborated boolean)
returns void language plpgsql security definer set search_path = pg_catalog as $$
declare
    reviewer text;
    application rt_residency.cases%rowtype;
    decided timestamptz := clock_timestamp();
begin
    perform rt_residency.lock_access(false);
    reviewer := rt_residency.reviewer(session_id);
    select c.* into application from rt_residency.cases c where c.id = target for update;
    perform 1 from rt_access.residency_assignments where case_id = target and user_id = reviewer for share;
    if not found or not rt_residency.is_assigned(target, reviewer) then
        raise exception 'Case unavailable' using errcode = '42501';
    end if;
    if application.workflow_stage is null or exists (
        select from rt_residency.cases newer where newer.claim_id = application.claim_id
          and (newer.opened_at, newer.id) > (application.opened_at, application.id)
    ) or decision is null or reason_code is null or reason_code = 'recovery' or not (
          (application.workflow_stage = 'submitted' and decision in ('approved','needs_more','refused','suspended','revoked'))
          or (application.workflow_stage = 'approved' and decision in ('suspended','revoked'))
          or (application.workflow_stage = 'suspended' and decision = 'revoked')
        ) or (decision = 'approved') <> (reason_code = 'confirmed') then
        raise exception 'Invalid decision' using errcode = '22023';
    end if;
    if decision = 'approved' and application.document_kind = 'other_official' and corroborated is distinct from true then
        raise exception 'Official correspondence requires independent corroboration' using errcode = '22023';
    end if;
    if decision = 'approved' and not exists (
        select from rt_evidence.documents d join rt_evidence.case_submissions s on s.case_id = d.case_id
        where d.case_id in (target, application.previous_case_id) and d.ready_at is not null
          and (d.delete_after is null or d.delete_after > clock_timestamp()) for share of d
    ) then raise exception 'Evidence unavailable' using errcode = '22023'; end if;
    insert into rt_residency.workflow_events(case_id,reviewer_id,outcome,reason) values(target,reviewer,decision,reason_code);
    if decision = 'needs_more' then
        delete from rt_evidence.case_submissions where case_id = target;
        update rt_residency.cases set workflow_stage = decision where id = target;
    else
        update rt_residency.cases set workflow_stage = decision, closed_at = coalesce(closed_at, decided) where id = target;
        update rt_residency.claims set status = case decision when 'approved' then 'verified'
            when 'suspended' then 'suspended' else 'revoked' end, moved_out_on = application.departure
            where id = application.claim_id;
        delete from rt_evidence.documents where case_id = target and ready_at is null;
    end if;
end;
$$;

create or replace function rt_residency.application_list(session_id text, staff boolean) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare employee text;
begin
    if staff then
        if not pg_has_role(session_user, 'renttruth_residency_verifier', 'member') then
            raise exception 'Verification unavailable' using errcode = '42501';
        end if;
        perform rt_residency.lock_access(false);
        employee := rt_residency.reviewer(session_id);
    else
        employee := rt_reviews.actor(session_id, false);
    end if;
    return (select coalesce(jsonb_agg(to_jsonb(detail) order by detail.opened_at desc), '[]'::jsonb) from (
        select c.id, b.identifier_value as bin, c.workflow_stage as stage, c.kind, c.resident_kind, c.departure,
            c.document_kind, c.linkage, c.opened_at, e.reason,
            (c.workflow_stage in ('refused','suspended','revoked') and not exists (
                select from rt_residency.cases a where a.previous_case_id = c.id
            )) as can_appeal,
            coalesce((select jsonb_agg(jsonb_build_object('id', d.id, 'mediaType', d.media_type) order by d.slot)
                from rt_evidence.documents d where d.ready_at is not null
                  and (d.case_id = c.id or ($2 and c.closed_at is null and d.case_id = c.previous_case_id))
                  and (d.delete_after is null or d.delete_after > clock_timestamp())
                  and (not $2 or exists (select from rt_evidence.case_submissions s where s.case_id = d.case_id))
            ),'[]'::jsonb) as documents
        from rt_residency.cases c join rt_residency.claims r on r.id = c.claim_id
        left join public.building_identifiers b on b.building_id = r.building_id and b.identifier_type = 'bin'
        left join lateral (select reason from rt_residency.workflow_events where case_id = c.id order by id desc limit 1) e on true
        where c.workflow_stage is not null and (
            (not $2 and r.account_id = employee) or
            ($2 and c.workflow_stage <> 'draft' and rt_residency.is_assigned(c.id, employee))
        )
        order by c.opened_at desc, c.id limit 100
    ) detail);
end;
$$;

-- The evidence service calls this inside its read transaction, before and after storage IO.
create function rt_evidence.document_scope(session_id text, target uuid)
returns table(media_type text, bytes integer, scope_id uuid, employee text)
language plpgsql set search_path = pg_catalog as $$
declare actor text;
begin
    perform rt_residency.lock_access(false);
    begin
        actor := rt_residency.reviewer(session_id);
    exception when insufficient_privilege then
        return;
    end;
    return query select d.media_type,d.bytes,scope.id,actor from rt_evidence.documents d
    join rt_evidence.case_submissions ready on ready.case_id = d.case_id
    join rt_residency.cases source on source.id = d.case_id
    join rt_residency.cases scope on scope.id = source.id or (scope.previous_case_id = source.id and scope.closed_at is null)
    join rt_access.residency_assignments a on a.case_id = scope.id and a.user_id = actor
    where d.id = target and d.ready_at is not null
      and rt_residency.is_assigned(scope.id, actor)
      and (d.delete_after is null or d.delete_after > clock_timestamp())
    limit 1 for share of d, a, scope;
end;
$$;

create function rt_evidence.record_document_denial(session_id text, reason text) returns void
language plpgsql security definer set search_path = pg_catalog as $$
declare employee text := rt_reviews.actor(session_id, true);
begin
    if reason is null or reason not in ('unavailable','file_operations_disabled','storage_unavailable') then
        raise exception 'Invalid denial reason' using errcode = '22023';
    end if;
    -- Only an authenticated staff attempt is attributable. No target is recorded on denial.
    if employee is not null then
        insert into rt_access.residency_audit(action,reason,result,actor_id)
        values ('document',reason,'denied',employee);
    end if;
end;
$$;

create or replace function rt_evidence.read_document(session_id text, target uuid)
returns table(media_type text, bytes integer) language plpgsql security definer set search_path = pg_catalog as $$
begin
    return query select s.media_type,s.bytes from rt_evidence.document_scope(session_id,target) s;
    if not found then perform rt_evidence.record_document_denial(session_id,'unavailable'); end if;
end;
$$;

create function rt_evidence.finish_document_delivery(session_id text, target uuid) returns boolean
language plpgsql security definer set search_path = pg_catalog as $$
declare delivery record;
begin
    select * into delivery from rt_evidence.document_scope(session_id,target);
    if not found then
        perform rt_evidence.record_document_denial(session_id,'unavailable');
        return false;
    end if;
    insert into rt_evidence.access_log(document_id, actor_id) values (target, delivery.employee);
    insert into rt_access.residency_audit(action,reason,result,actor_id,case_id,document_id)
    values ('document','authorized','issued',delivery.employee,delivery.scope_id,target);
    return true;
end;
$$;

create function rt_evidence.prune_residency_audit() returns void
language sql security definer set search_path = pg_catalog as $$
    delete from rt_access.residency_audit where id in (
        select id from rt_access.residency_audit where occurred_at < now() - interval '90 days'
        order by occurred_at,id limit 1000
    )
$$;

alter function rt_access.replay_recovery(jsonb,timestamptz) rename to replay_casework_recovery;
create function rt_access.replay_recovery(events jsonb,snapshot_at timestamptz) returns void
language plpgsql security definer set search_path = pg_catalog as $$
begin
    perform rt_residency.lock_access(true);
    -- A snapshot cannot establish live operator trust, assignments, or verification grants.
    with removed as (delete from rt_access.residency_permissions returning user_id,permission)
    insert into rt_access.residency_audit(action,reason,result,capability,reviewer_id)
    select 'revoke','recovery','applied',permission,user_id from removed;
    with removed as (delete from rt_access.residency_assignments returning user_id,case_id)
    insert into rt_access.residency_audit(action,reason,result,prior_reviewer_id,case_id)
    select 'unassign','recovery','applied',user_id,case_id from removed;
    delete from rt_access.residency_operator_logins;
    perform rt_access.replay_casework_recovery(events,snapshot_at);
end;
$$;

revoke all on function rt_access.residency_operator(), rt_access.operator_residency_permission(text,text,boolean),
    rt_access.restrict_residency(), rt_access.replay_recovery(jsonb,timestamptz),
    rt_residency.lock_access(boolean), rt_residency.reviewer(text), rt_residency.reviewer_allowed(uuid,text),
    rt_residency.dispatcher(), rt_residency.assign_application(uuid,text,text,text),
    rt_residency.revoke_assignment(uuid,text,text), rt_residency.assignment_status(uuid),
    rt_residency.recuse_application(text,uuid,text), rt_evidence.document_scope(text,uuid),
    rt_evidence.record_document_denial(text,text), rt_evidence.finish_document_delivery(text,uuid),
    rt_evidence.prune_residency_audit() from public;

grant execute on function rt_access.operator_residency_permission(text,text,boolean) to renttruth_access_operator;
grant execute on function rt_residency.pending_assignments(), rt_residency.assign_application(uuid,text,text,text),
    rt_residency.revoke_assignment(uuid,text,text), rt_residency.assignment_status(uuid) to renttruth_residency_dispatcher;
grant execute on function rt_residency.recuse_application(text,uuid,text) to renttruth_residency_verifier;
grant usage on schema rt_evidence to renttruth_residency_verifier;
grant execute on function rt_evidence.record_document_denial(text,text) to renttruth_evidence_runtime, renttruth_residency_verifier;
grant execute on function rt_evidence.finish_document_delivery(text,uuid) to renttruth_evidence_runtime;
grant execute on function rt_evidence.prune_residency_audit() to renttruth_evidence_maintenance;

commit;
