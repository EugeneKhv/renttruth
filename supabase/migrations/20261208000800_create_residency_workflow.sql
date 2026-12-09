begin;

alter table rt_residency.cases
    add column workflow_stage text check (workflow_stage in ('draft','submitted','needs_more','approved','refused','suspended','revoked')),
    add column resident_kind text check (resident_kind in ('current','former')),
    add column departure date,
    add column document_kind text check (document_kind in ('lease','utility','rent_receipt','management_letter','other_official')),
    add column linkage text check (linkage in ('named_document','independent_record','authorized_confirmation')),
    add column previous_case_id uuid references rt_residency.cases(id) on delete cascade,
    add constraint application_details check (workflow_stage is null or (
        resident_kind is not null and document_kind is not null and linkage is not null
        and ((resident_kind = 'former') = (departure is not null))
    ));
create unique index residency_one_appeal_idx on rt_residency.cases(previous_case_id) where previous_case_id is not null;

create table rt_residency.workflow_events (
    id bigint generated always as identity primary key,
    case_id uuid not null references rt_residency.cases(id) on delete cascade,
    reviewer_id text references rt_auth."user"(id) on delete set null,
    outcome text not null check (outcome in ('approved','needs_more','refused','suspended','revoked')),
    reason text not null check (reason in ('confirmed','unreadable','identity_link','address_mismatch','dates','insufficient','authenticity','recovery')),
    created_at timestamptz not null default clock_timestamp()
);
create index residency_workflow_latest_idx on rt_residency.workflow_events(case_id, id desc);
create index residency_workflow_reviewer_idx on rt_residency.workflow_events(reviewer_id);

create function rt_residency.guard_workflow_closure() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
    if old.workflow_stage is not null and old.closed_at is null and new.closed_at is not null
      and new.workflow_stage not in ('approved','refused','suspended','revoked') then
        raise exception 'Use the application workflow for this case' using errcode = '42501';
    end if;
    return new;
end;
$$;
create trigger guard_workflow_closure before update of closed_at on rt_residency.cases
    for each row execute function rt_residency.guard_workflow_closure();

create table rt_residency.action_quota (
    account_id text not null references rt_auth."user"(id) on delete cascade,
    action text not null check (action in ('application','upload','appeal')),
    window_start timestamptz not null,
    attempts integer not null,
    primary key (account_id, action)
);
create role renttruth_residency_applicant nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;

create function rt_residency.take_quota(session_id text, purpose text) returns boolean
language plpgsql security definer set search_path = pg_catalog as $$
declare
    author text := rt_reviews.actor(session_id, false);
    moment timestamptz := clock_timestamp();
    period interval;
    maximum integer;
begin
    if author is null then raise exception 'Session required' using errcode = '42501'; end if;
    case purpose
        when 'application' then period := interval '1 day'; maximum := 5;
        when 'upload' then period := interval '1 hour'; maximum := 12;
        when 'appeal' then period := interval '1 day'; maximum := 3;
        else raise exception 'Invalid quota' using errcode = '22023';
    end case;
    insert into rt_residency.action_quota as q(account_id, action, window_start, attempts)
        values (author, purpose, moment, 1)
    on conflict (account_id, action) do update
        set attempts = case when q.window_start + period <= moment then 1 else q.attempts + 1 end,
            window_start = case when q.window_start + period <= moment then moment else q.window_start end
        where q.window_start + period <= moment or q.attempts < maximum;
    return found;
end;
$$;

create function rt_residency.begin_application(session_id text, bin text, kind text, left_on date, document text, connection text)
returns uuid language plpgsql security definer set search_path = pg_catalog as $$
declare
    author text := rt_reviews.actor(session_id, false);
    today date := (now() at time zone 'America/New_York')::date;
    building uuid;
    claim uuid;
    existing uuid;
begin
    if author is null then raise exception 'Session required' using errcode = '42501'; end if;
    if kind is null or kind not in ('current','former') or (kind = 'former') <> (left_on is not null)
        or left_on > today or left_on + interval '24 months' < today then
        raise exception 'Invalid residence dates' using errcode = '22023';
    end if;
    select b.building_id into building from public.building_identifiers b
        join public.catalog_public_building_profiles p on p.bin = b.identifier_value
        where p.bin = $2 and b.identifier_type = 'bin' and b.verified_at is not null;
    if not found then raise exception 'Building unavailable' using errcode = '22023'; end if;
    insert into rt_residency.claims(account_id,building_id)
        values(author,building) on conflict (account_id,building_id) do nothing;
    select id into claim from rt_residency.claims where account_id = author and building_id = building for update;
    select id into existing from rt_residency.cases where claim_id = claim order by opened_at desc, id desc limit 1;
    if found then return existing; end if;
    insert into rt_residency.cases(claim_id,kind,workflow_stage,resident_kind,departure,document_kind,linkage)
        values(claim,'initial','draft',kind,left_on,document,connection) returning id into existing;
    return existing;
end;
$$;

create function rt_residency.submit_application(session_id text, target uuid) returns void
language plpgsql security definer set search_path = pg_catalog as $$
declare
    author text := rt_reviews.actor(session_id, false);
    application rt_residency.cases%rowtype;
    today date := (now() at time zone 'America/New_York')::date;
begin
    select c.* into application from rt_residency.cases c join rt_residency.claims r on r.id = c.claim_id
      where c.id = target and r.account_id = author and c.workflow_stage in ('draft','needs_more') for update of c;
    if not found then raise exception 'Application unavailable' using errcode = '42501'; end if;
    if application.kind <> 'appeal' and application.departure + interval '24 months' < today then
        raise exception 'Former resident window ended' using errcode = '22023';
    end if;
    if application.workflow_stage = 'needs_more' and not exists (
        select from rt_evidence.documents d where d.case_id = target
          and d.ready_at > (select max(created_at) from rt_residency.workflow_events where case_id = target and outcome = 'needs_more')
          and d.delete_after > clock_timestamp()
    ) then raise exception 'Additional evidence required' using errcode = '22023'; end if;
    perform rt_evidence.submit_case(session_id, target);
    update rt_residency.cases set workflow_stage = 'submitted' where id = target;
end;
$$;

create function rt_residency.appeal_application(session_id text, target uuid) returns uuid
language plpgsql security definer set search_path = pg_catalog as $$
declare
    author text := rt_reviews.actor(session_id, false);
    original rt_residency.cases%rowtype;
    appeal uuid;
begin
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

create function rt_residency.is_assigned(target uuid, reviewer text) returns boolean
language sql stable set search_path = pg_catalog as $$
    select exists (
        select from rt_residency.cases c join rt_residency.claims r on r.id = c.claim_id
        join rt_access.residency_assignments a on a.case_id = c.id and a.user_id = reviewer
        where c.id = target and r.account_id <> reviewer
          and not exists (select from rt_residency.workflow_events e join rt_residency.cases prior on prior.id = e.case_id
            where c.kind = 'appeal' and prior.claim_id = c.claim_id and prior.id <> c.id and e.reviewer_id = reviewer)
          and not exists (select from rt_residency.case_decisions e join rt_residency.cases prior on prior.id = e.case_id
            where c.kind = 'appeal' and prior.claim_id = c.claim_id and prior.id <> c.id and e.verifier_id = reviewer)
    )
$$;

create function rt_residency.assign_application(target uuid, reviewer text) returns void
language plpgsql security definer set search_path = pg_catalog as $$
declare
    assignee text;
begin
    select id into assignee from rt_auth."user" where id = reviewer or email = lower(btrim(reviewer));
    perform 1 from rt_residency.cases c join rt_residency.claims r on r.id = c.claim_id
      join rt_access.principals p on p.user_id = assignee and p.role in ('moderator','admin') and p.status = 'active'
      join rt_auth."user" u on u.id = p.user_id and u."emailVerified" and u."twoFactorEnabled"
      where c.id = target and c.workflow_stage in ('submitted','needs_more','approved','suspended') and r.account_id <> assignee
        and not exists (select from rt_residency.workflow_events e join rt_residency.cases prior on prior.id = e.case_id
          where c.kind = 'appeal' and prior.claim_id = c.claim_id and prior.id <> c.id and e.reviewer_id = assignee)
        and not exists (select from rt_residency.case_decisions e join rt_residency.cases prior on prior.id = e.case_id
          where c.kind = 'appeal' and prior.claim_id = c.claim_id and prior.id <> c.id and e.verifier_id = assignee)
      for update of c;
    if not found then raise exception 'Reviewer unavailable for case' using errcode = '42501'; end if;
    delete from rt_access.residency_assignments where case_id = target and user_id <> assignee;
    insert into rt_access.residency_assignments(case_id,user_id) values(target,assignee) on conflict do nothing;
end;
$$;

create function rt_residency.pending_assignments()
returns table(case_id uuid, bin text, kind text, opened_at timestamptz)
language sql stable security definer set search_path = pg_catalog as $$
    select c.id, b.identifier_value, c.kind, c.opened_at from rt_residency.cases c
    join rt_residency.claims r on r.id = c.claim_id
    left join public.building_identifiers b on b.building_id = r.building_id and b.identifier_type = 'bin'
    where c.workflow_stage = 'submitted' and not exists (
        select from rt_access.residency_assignments a join rt_access.principals p on p.user_id = a.user_id
        where a.case_id = c.id and p.status = 'active' and p.role in ('moderator','admin')
    )
    order by c.opened_at, c.id limit 100
$$;

create function rt_residency.review_application(session_id text, target uuid, decision text, reason_code text, corroborated boolean)
returns void language plpgsql security definer set search_path = pg_catalog as $$
declare
    reviewer text := rt_reviews.actor(session_id, true);
    application rt_residency.cases%rowtype;
    decided timestamptz := clock_timestamp();
begin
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
          and (d.delete_after is null or d.delete_after > clock_timestamp())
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

create function rt_residency.can_upload(session_id text, target uuid) returns boolean
language sql security definer set search_path = pg_catalog as $$
    select exists (
      select from rt_residency.cases c join rt_residency.claims r on r.id = c.claim_id
      where c.id = target and c.workflow_stage in ('draft','needs_more')
        and r.account_id = rt_reviews.actor(session_id,false)
    )
$$;

create function rt_evidence.discard_draft(session_id text, target_case uuid, target uuid) returns boolean
language plpgsql security definer set search_path = pg_catalog as $$
declare
    author text := rt_reviews.actor(session_id, false);
begin
    perform 1 from rt_residency.cases c join rt_residency.claims r on r.id = c.claim_id
      where c.id = target_case and r.account_id = author and c.workflow_stage in ('draft','needs_more')
      for update of c;
    if not found then return false; end if;
    delete from rt_evidence.documents where id = target and case_id = target_case;
    return found;
end;
$$;

create function rt_residency.application_list(session_id text, staff boolean) returns jsonb
language sql security definer set search_path = pg_catalog as $$
    with viewer as (select rt_reviews.actor($1,$2) as id)
    select coalesce(jsonb_agg(to_jsonb(detail) order by detail.opened_at desc), '[]'::jsonb) from (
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
        from rt_residency.cases c join rt_residency.claims r on r.id = c.claim_id cross join viewer
        left join public.building_identifiers b on b.building_id = r.building_id and b.identifier_type = 'bin'
        left join lateral (select reason from rt_residency.workflow_events where case_id = c.id order by id desc limit 1) e on true
        where c.workflow_stage is not null and (
            (not $2 and r.account_id = viewer.id) or
            ($2 and pg_has_role(session_user, 'renttruth_residency_verifier', 'member')
               and c.workflow_stage <> 'draft' and rt_residency.is_assigned(c.id, viewer.id))
        )
        order by c.opened_at desc, c.id limit 100
    ) detail
$$;

-- Appeal reviewers may read only evidence from the challenged case or their own assigned case.
create or replace function rt_evidence.read_document(session_id text, target uuid)
returns table(media_type text, bytes integer) language plpgsql security definer set search_path = pg_catalog as $$
declare
    actor text := rt_reviews.actor(session_id, true);
    document rt_evidence.documents%rowtype;
begin
    select d.* into document from rt_evidence.documents d
    join rt_evidence.case_submissions ready on ready.case_id = d.case_id
    join rt_residency.cases source on source.id = d.case_id
    join rt_residency.cases scope on scope.id = source.id or (scope.previous_case_id = source.id and scope.closed_at is null)
    join rt_access.residency_assignments a on a.case_id = scope.id and a.user_id = actor
    where d.id = target and d.ready_at is not null
      and rt_residency.is_assigned(scope.id, actor)
      and (d.delete_after is null or d.delete_after > clock_timestamp())
    limit 1 for share of d, a, scope;
    if not found then return; end if;
    insert into rt_evidence.access_log(document_id, actor_id) values (document.id, actor);
    return query select document.media_type, document.bytes;
end;
$$;

alter function rt_access.replay_recovery(jsonb, timestamptz) rename to replay_evidence_recovery;
create function rt_access.replay_recovery(events jsonb, snapshot_at timestamptz) returns void
language plpgsql security definer set search_path = pg_catalog as $$
begin
    perform rt_access.replay_evidence_recovery(events, snapshot_at);
    with changed as (
        update rt_residency.cases
          set workflow_stage = case workflow_stage when 'approved' then 'suspended' else 'needs_more' end
          where workflow_stage in ('approved','submitted')
          returning id, workflow_stage
    )
    insert into rt_residency.workflow_events(case_id, outcome, reason)
        select id, workflow_stage, 'recovery' from changed;
end;
$$;
revoke all on function rt_access.replay_recovery(jsonb, timestamptz) from public;

revoke all on function rt_residency.take_quota(text,text), rt_residency.begin_application(text,text,text,date,text,text),
    rt_residency.submit_application(text,uuid), rt_residency.appeal_application(text,uuid),
    rt_residency.is_assigned(uuid,text), rt_residency.assign_application(uuid,text),
    rt_residency.review_application(text,uuid,text,text,boolean), rt_residency.application_list(text,boolean),
    rt_evidence.discard_draft(text,uuid,uuid), rt_residency.can_upload(text,uuid),
    rt_residency.pending_assignments() from public;
revoke all on function rt_residency.guard_workflow_closure() from public;
grant usage on schema rt_residency to renttruth_residency_applicant, renttruth_access_operator;
grant execute on function rt_residency.take_quota(text,text), rt_residency.begin_application(text,text,text,date,text,text),
    rt_residency.submit_application(text,uuid), rt_residency.appeal_application(text,uuid),
    rt_residency.application_list(text,boolean), rt_residency.can_upload(text,uuid) to renttruth_residency_applicant;
grant execute on function rt_residency.assign_application(uuid,text), rt_residency.pending_assignments() to renttruth_access_operator;
grant execute on function rt_residency.review_application(text,uuid,text,text,boolean),
    rt_residency.application_list(text,boolean) to renttruth_residency_verifier;
grant execute on function rt_evidence.discard_draft(text,uuid,uuid) to renttruth_evidence_runtime;

commit;
