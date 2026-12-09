begin;

alter table rt_access.role_permissions drop constraint role_permissions_permission_check;
alter table rt_access.role_permissions add check (permission in (
    'moderation.queue','accounts.manage','security.audit.read','staff.directory.read','system.health.read'
));
insert into rt_access.role_permissions values ('admin','system.health.read');

create schema rt_monitor;
create role renttruth_monitor_probe nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
create role renttruth_backup_reporter nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
create role renttruth_session_janitor nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
revoke all on schema rt_monitor from public;

create table rt_monitor.observations (
    component text primary key check (component in ('catalog','document_pipeline','evidence_cleanup',
        'session_cleanup','journal_cleanup','backup','wal')),
    state text not null check (state in ('healthy','warning','unavailable','not_configured','not_verified')),
    observed_at timestamptz not null,
    last_success_at timestamptz,
    delayed bigint,
    failed bigint,
    check (last_success_at is null or last_success_at<=observed_at),
    check ((delayed is null and failed is null) or (component='evidence_cleanup' and delayed>=0 and failed>=0))
);

-- No arbitrary messages, keys, paths or source credentials can be recorded.
create function rt_monitor.record(component_name text, state_name text, completed_at timestamptz,
    delayed_count bigint default null, failed_count bigint default null)
returns void language plpgsql set search_path=pg_catalog as $$
declare observed timestamptz := clock_timestamp();
begin
    if completed_at>observed or (state_name='healthy' and completed_at is null) then
        raise exception 'Invalid observation time' using errcode='22023';
    end if;
    insert into rt_monitor.observations(component,state,observed_at,last_success_at,delayed,failed)
    values(component_name,state_name,observed,completed_at,delayed_count,failed_count)
    on conflict(component) do update
      set state=excluded.state,observed_at=excluded.observed_at,
        last_success_at=greatest(rt_monitor.observations.last_success_at,excluded.last_success_at),
        delayed=excluded.delayed,failed=excluded.failed
    where rt_monitor.observations.observed_at<=excluded.observed_at;
end;
$$;

create function rt_monitor.record_probe(component_name text, state_name text) returns void
language plpgsql security definer set search_path=pg_catalog as $$
begin
    if component_name not in ('catalog','document_pipeline') or component_name is null then
        raise exception 'Invalid probe' using errcode='22023';
    end if;
    perform rt_monitor.record(component_name,state_name,case when state_name='healthy' then clock_timestamp() end);
end;
$$;

create function rt_monitor.observe_wal() returns void
language plpgsql security definer set search_path=pg_catalog as $$
declare info record;
begin
    if current_setting('archive_mode')='off' then
        perform rt_monitor.record('wal','not_configured',null);
        return;
    end if;
    select last_archived_time,last_failed_time into info from pg_catalog.pg_stat_archiver;
    perform rt_monitor.record('wal',case
        when info.last_failed_time>coalesce(info.last_archived_time,'-infinity'::timestamptz) then 'warning'
        when info.last_archived_time is null then 'not_verified'
        else 'healthy' end,info.last_archived_time);
end;
$$;

-- Consume the completion time of an existing backup verification, never launch a backup.
create function rt_monitor.record_backup(state_name text, completed_at timestamptz) returns void
language plpgsql security definer set search_path=pg_catalog as $$
begin
    if (state_name='healthy') is distinct from (completed_at is not null) then
        raise exception 'A verified backup completion time is required' using errcode='22023';
    end if;
    perform rt_monitor.record('backup',state_name,completed_at);
end;
$$;

create function rt_monitor.record_evidence_cleanup(succeeded boolean) returns void
language plpgsql security definer set search_path=pg_catalog as $$
declare
    delayed_count bigint;
    failed_count bigint;
    due_count bigint;
    state_name text;
begin
    select count(*) filter (where q.next_attempt_at>statement_timestamp()),
           count(*) filter (where q.attempts>0),
           count(*) filter (where q.next_attempt_at<=statement_timestamp())
    into delayed_count,failed_count,due_count from rt_evidence.deletion_queue q;
    state_name := case when succeeded is distinct from true then 'unavailable'
        when delayed_count>0 or failed_count>0 or due_count>0
          or exists (select from rt_evidence.documents d where d.delete_after<=statement_timestamp()) then 'warning'
        else 'healthy' end;
    perform rt_monitor.record('evidence_cleanup',state_name,case when state_name='healthy' then clock_timestamp() end,
        delayed_count,failed_count);
end;
$$;

create or replace function rt_evidence.prune_residency_audit() returns void
language plpgsql security definer set search_path=pg_catalog as $$
begin
    delete from rt_access.residency_audit where id in (
        select id from rt_access.residency_audit where occurred_at<now()-interval '90 days'
        order by occurred_at,id limit 1000
    );
    if exists (select from rt_access.residency_audit where occurred_at<now()-interval '90 days') then
        perform rt_monitor.record('journal_cleanup','warning',null);
    else
        perform rt_monitor.record('journal_cleanup','healthy',clock_timestamp());
    end if;
end;
$$;

create function rt_monitor.record_journal_failure() returns void
language sql security definer set search_path=pg_catalog as $$
    select rt_monitor.record('journal_cleanup','unavailable',null)
$$;

create function rt_monitor.cleanup_sessions() returns void
language plpgsql security definer set search_path=pg_catalog as $$
begin
    delete from rt_auth.session where "expiresAt"<=current_timestamp-interval '6 days';
    perform rt_monitor.record('session_cleanup','healthy',clock_timestamp());
end;
$$;

create function rt_monitor.record_session_failure() returns void
language sql security definer set search_path=pg_catalog as $$
    select rt_monitor.record('session_cleanup','unavailable',null)
$$;

create function rt_monitor.snapshot(session_id text)
returns table(component text,state text,observed_at timestamptz,last_success_at timestamptz, delayed bigint, failed bigint)
language plpgsql security definer set search_path=pg_catalog as $$
declare employee text := rt_reviews.actor(session_id,true);
begin
    perform 1 from rt_access.principals p join rt_access.role_permissions rp on rp.role=p.role
      where p.user_id=employee and rp.permission='system.health.read' for share of rp;
    if not found then raise exception 'System health unavailable' using errcode='42501'; end if;

    return query select 'postgres'::text,'healthy'::text,statement_timestamp(),statement_timestamp(),null::bigint,null::bigint
    union all
    select components.key,
        case
          when o.state is null then components.initial
          when o.observed_at<statement_timestamp()-components.fresh_for
            or (o.state='healthy' and o.last_success_at<statement_timestamp()-components.fresh_for) then 'stale'
          else o.state end,
        o.observed_at,o.last_success_at,o.delayed,o.failed
    from (values ('catalog','not_verified',interval '15 minutes'),
        ('document_pipeline','not_verified',interval '15 minutes'),
        ('evidence_cleanup','not_verified',interval '2 hours'),
        ('session_cleanup','not_verified',interval '2 hours'),
        ('journal_cleanup','not_verified',interval '2 hours'),
        ('backup','not_configured',interval '48 hours'),
        ('wal','not_verified',interval '2 hours')) components(key,initial,fresh_for)
    left join rt_monitor.observations o on o.component=components.key;
end;
$$;

alter function rt_access.replay_recovery(jsonb,timestamptz) rename to replay_staff_access_recovery;
create function rt_access.replay_recovery(events jsonb,snapshot_at timestamptz) returns void
language plpgsql security definer set search_path=pg_catalog as $$
begin
    perform rt_access.replay_staff_access_recovery(events,snapshot_at);
    delete from rt_monitor.observations;
end;
$$;

revoke all on function rt_access.replay_recovery(jsonb,timestamptz) from public;
revoke all on all functions in schema rt_monitor from public;
grant usage on schema rt_monitor to renttruth_staff_console,renttruth_monitor_probe,renttruth_backup_reporter,
    renttruth_session_janitor,renttruth_evidence_maintenance;
grant execute on function rt_monitor.snapshot(text) to renttruth_staff_console;
grant execute on function rt_monitor.record_probe(text,text),rt_monitor.observe_wal() to renttruth_monitor_probe;
grant execute on function rt_monitor.record_backup(text,timestamptz) to renttruth_backup_reporter;
grant execute on function rt_monitor.cleanup_sessions(),rt_monitor.record_session_failure() to renttruth_session_janitor;
grant execute on function rt_monitor.record_evidence_cleanup(boolean),rt_monitor.record_journal_failure() to renttruth_evidence_maintenance;

commit;
