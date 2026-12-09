begin;

create schema rt_evidence;
revoke all on schema rt_evidence from public;
create role renttruth_evidence_runtime nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
create role renttruth_evidence_maintenance nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;

create table rt_evidence.documents (
    id uuid primary key default gen_random_uuid(),
    case_id uuid not null references rt_residency.cases(id) on delete cascade,
    slot smallint not null check (slot between 1 and 3),
    reserved_at timestamptz not null default clock_timestamp(),
    media_type text check (media_type in ('application/pdf', 'image/png')),
    bytes integer check (bytes between 1 and 10000000),
    ready_at timestamptz,
    delete_after timestamptz,
    unique (case_id, slot),
    check ((ready_at is null and media_type is null and bytes is null) or
           (ready_at is not null and media_type is not null and bytes is not null))
);
create index evidence_deadline_idx on rt_evidence.documents(delete_after) where delete_after is not null;
create table rt_evidence.case_submissions (
    case_id uuid primary key references rt_residency.cases(id) on delete cascade,
    submitted_at timestamptz not null default clock_timestamp()
);

create table rt_evidence.deletion_queue (
    id uuid primary key,
    queued_at timestamptz not null default clock_timestamp(),
    next_attempt_at timestamptz not null default clock_timestamp(),
    attempts integer not null default 0
);
create index evidence_retry_idx on rt_evidence.deletion_queue(next_attempt_at, id);
create table rt_evidence.access_log (
    id bigint generated always as identity primary key,
    document_id uuid not null references rt_evidence.documents(id) on delete cascade,
    actor_id text references rt_auth."user"(id) on delete set null,
    opened_at timestamptz not null default clock_timestamp()
);
create index evidence_log_document_idx on rt_evidence.access_log(document_id);
create index evidence_log_actor_idx on rt_evidence.access_log(actor_id);

create function rt_evidence.enqueue_deleted() returns trigger
language plpgsql security definer set search_path = pg_catalog as $$
begin
    insert into rt_evidence.deletion_queue(id) values (old.id) on conflict do nothing;
    return old;
end;
$$;
create trigger enqueue_deleted_evidence after delete on rt_evidence.documents
    for each row execute function rt_evidence.enqueue_deleted();

-- Case lifecycle and retention changes serialize on the claim.
create function rt_evidence.case_retention() returns trigger
language plpgsql security definer set search_path = pg_catalog as $$
begin
    perform 1 from rt_residency.claims where id = new.claim_id for update;
    if tg_op = 'INSERT' then
        if new.kind = 'appeal' and new.closed_at is null then
            update rt_evidence.documents d set delete_after = null
            from rt_residency.cases c where c.id = d.case_id and c.claim_id = new.claim_id
              and d.ready_at is not null and d.delete_after > clock_timestamp()
              and exists (select 1 from rt_evidence.case_submissions s where s.case_id = d.case_id);
        end if;
    elsif old.closed_at is null and new.closed_at is not null then
        update rt_evidence.documents d set delete_after = new.closed_at + interval '30 days'
        from rt_residency.cases c where c.id = d.case_id and c.claim_id = new.claim_id
          and d.ready_at is not null and d.delete_after is null;
    end if;
    return new;
end;
$$;
create trigger evidence_case_retention after insert or update of closed_at on rt_residency.cases
    for each row execute function rt_evidence.case_retention();

create function rt_evidence.reserve(session_id text, target_case uuid) returns uuid
language plpgsql security definer set search_path = pg_catalog as $$
declare
    actor text := rt_reviews.actor(session_id, false);
    slot_number smallint;
    document uuid;
begin
    perform 1 from rt_residency.cases c join rt_residency.claims r on r.id = c.claim_id
      where c.id = target_case and r.account_id = actor and c.closed_at is null for update of c;
    if not found then raise exception 'Evidence case unavailable' using errcode = '42501'; end if;
    if exists (select 1 from rt_evidence.case_submissions where case_id = target_case) then
        raise exception 'Evidence already submitted' using errcode = '42501';
    end if;
    delete from rt_evidence.documents where case_id = target_case and delete_after <= clock_timestamp();
    select s into slot_number from generate_series(1,3) s
        where not exists (select 1 from rt_evidence.documents where case_id = target_case and slot = s)
        order by s limit 1;
    if not found then raise exception 'Evidence limit reached' using errcode = '23514'; end if;
    insert into rt_evidence.documents(case_id, slot, delete_after)
        values (target_case, slot_number, clock_timestamp() + interval '24 hours') returning id into document;
    return document;
end;
$$;

create function rt_evidence.lock_upload(session_id text, target uuid) returns boolean
language plpgsql security definer set search_path = pg_catalog as $$
declare
    actor text := rt_reviews.actor(session_id, false);
begin
    perform 1 from rt_residency.cases c join rt_residency.claims r on r.id = c.claim_id
        join rt_evidence.documents d on d.case_id = c.id
        where d.id = target and r.account_id = actor and c.closed_at is null
          and d.ready_at is null and d.delete_after > clock_timestamp()
        for update of c, d;
    return found;
end;
$$;

create function rt_evidence.finish_upload(session_id text, target uuid, content_type text, content_bytes integer)
returns boolean language plpgsql security definer set search_path = pg_catalog as $$
begin
    if not rt_evidence.lock_upload(session_id, target) then return false; end if;
    update rt_evidence.documents set ready_at = clock_timestamp(), media_type = content_type,
        bytes = content_bytes where id = target;
    return true;
end;
$$;

create function rt_evidence.submit_case(session_id text, target_case uuid) returns void
language plpgsql security definer set search_path = pg_catalog as $$
declare
    actor text := rt_reviews.actor(session_id, false);
begin
    perform 1 from rt_residency.cases c join rt_residency.claims r on r.id = c.claim_id
      where c.id = target_case and r.account_id = actor and c.closed_at is null for update of c;
    if not found then raise exception 'Evidence case unavailable' using errcode = '42501'; end if;
    if exists (select 1 from rt_evidence.case_submissions where case_id = target_case) then return; end if;
    delete from rt_evidence.documents where case_id = target_case and delete_after <= clock_timestamp();
    if not exists (select 1 from rt_evidence.documents where case_id = target_case and ready_at is not null)
      or exists (select 1 from rt_evidence.documents where case_id = target_case and ready_at is null) then
        raise exception 'Evidence is not ready for submission' using errcode = '23514';
    end if;
    insert into rt_evidence.case_submissions(case_id) values (target_case);
    update rt_evidence.documents set delete_after = null where case_id = target_case;
    if not found then raise exception 'Evidence is not ready for submission' using errcode = '23514'; end if;
end;
$$;

create function rt_evidence.read_document(session_id text, target uuid)
returns table(media_type text, bytes integer) language plpgsql security definer set search_path = pg_catalog as $$
declare
    actor text := rt_reviews.actor(session_id, true);
    document rt_evidence.documents%rowtype;
begin
    select d.* into document from rt_evidence.documents d
    join rt_evidence.case_submissions ready on ready.case_id = d.case_id
    join rt_residency.cases c on c.id = d.case_id
    join rt_residency.claims r on r.id = c.claim_id
    join rt_access.residency_assignments a on a.case_id = c.id and a.user_id = actor
    where d.id = target and r.account_id <> actor and d.ready_at is not null
      and (d.delete_after is null or d.delete_after > clock_timestamp())
    for share of d, a;
    if not found then return; end if;
    insert into rt_evidence.access_log(document_id, actor_id) values (document.id, actor);
    return query select document.media_type, document.bytes;
end;
$$;

create function rt_evidence.cancel_upload(session_id text, target uuid) returns void
language sql security definer set search_path = pg_catalog as $$
    delete from rt_evidence.documents d using rt_residency.cases c, rt_residency.claims r
    where d.id = target and d.ready_at is null and d.case_id = c.id and c.claim_id = r.id
      and r.account_id = rt_reviews.actor(session_id, false)
$$;

create function rt_evidence.expire_documents(batch_size integer) returns integer
language plpgsql security definer set search_path = pg_catalog as $$
declare affected integer;
begin
    with due as (
        select id from rt_evidence.documents where delete_after <= clock_timestamp()
        order by delete_after for update skip locked limit least(greatest(batch_size, 1), 100)
    )
    delete from rt_evidence.documents d using due where d.id = due.id;
    get diagnostics affected = row_count;
    return affected;
end;
$$;

create function rt_evidence.next_deletion() returns uuid
language sql security definer set search_path = pg_catalog as $$
    select id from rt_evidence.deletion_queue where next_attempt_at <= clock_timestamp()
    order by next_attempt_at, id for update skip locked limit 1
$$;

create function rt_evidence.finish_deletion(target uuid, removed boolean) returns void
language plpgsql security definer set search_path = pg_catalog as $$
begin
    if removed then
        delete from rt_evidence.deletion_queue where id = target;
    else
        update rt_evidence.deletion_queue set attempts = least(attempts, 1000) + 1,
            next_attempt_at = clock_timestamp() + interval '5 minutes' where id = target;
    end if;
end;
$$;

-- Physical files absent from restored metadata must be removed too.
create function rt_evidence.track_orphan(target uuid) returns void
language sql security definer set search_path = pg_catalog as $$
    insert into rt_evidence.deletion_queue(id)
    select target where not exists (select 1 from rt_evidence.documents where id = target)
    on conflict do nothing
$$;

create function rt_evidence.lock_for_rotation(target uuid) returns boolean
language plpgsql security definer set search_path = pg_catalog as $$
begin
    perform 1 from rt_evidence.documents where id = target and ready_at is not null for update;
    return found;
end;
$$;

alter function rt_access.replay_recovery(jsonb, timestamptz) rename to replay_review_recovery;
create function rt_access.replay_recovery(events jsonb, snapshot_at timestamptz) returns void
language plpgsql security definer set search_path = pg_catalog as $$
begin
    perform rt_access.replay_review_recovery(events, snapshot_at);
    -- Evidence is intentionally outside database backups. Never restore an access grant to old bytes.
    delete from rt_evidence.documents;
    delete from rt_evidence.case_submissions;
end;
$$;
revoke all on function rt_access.replay_recovery(jsonb, timestamptz) from public;

revoke all on all functions in schema rt_evidence from public;
grant usage on schema rt_evidence to renttruth_evidence_runtime, renttruth_evidence_maintenance;
grant execute on function rt_evidence.reserve(text, uuid), rt_evidence.lock_upload(text, uuid),
    rt_evidence.finish_upload(text, uuid, text, integer), rt_evidence.read_document(text, uuid),
    rt_evidence.cancel_upload(text, uuid), rt_evidence.submit_case(text, uuid)
    to renttruth_evidence_runtime;
grant execute on function rt_evidence.expire_documents(integer), rt_evidence.next_deletion(),
    rt_evidence.finish_deletion(uuid, boolean), rt_evidence.track_orphan(uuid), rt_evidence.lock_for_rotation(uuid)
    to renttruth_evidence_maintenance;
commit;
