begin;

revoke select on rt_access.residency_audit from renttruth_residency_auditor;
create view rt_access.recent_residency_audit with (security_barrier=true) as
select id,occurred_at,action,reason,result,capability,actor_id,reviewer_id,prior_reviewer_id,case_id,document_id
from rt_access.residency_audit where occurred_at>=statement_timestamp()-interval '2160 hours';
revoke all on rt_access.recent_residency_audit from public;
grant select on rt_access.recent_residency_audit to renttruth_residency_auditor;

create or replace function rt_residency.assignment_history(session_id text, action_filter text, page_number integer)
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
        select a.* from rt_access.recent_residency_audit a where a.action in ('assign','reassign','unassign','recuse')
          and ($2='any' or a.action=$2)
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

alter table rt_monitor.observations add column pending bigint
    check (pending is null or (component='journal_cleanup' and pending>=0));

create or replace function rt_evidence.prune_residency_audit() returns void
language plpgsql security definer set search_path=pg_catalog as $$
declare
    cutoff timestamptz := statement_timestamp()-interval '2160 hours';
    remaining bigint;
begin
    delete from rt_access.residency_audit where id in (
        select id from rt_access.residency_audit where occurred_at<cutoff
        order by occurred_at,id limit 1000
    );
    select count(*) into remaining from rt_access.residency_audit where occurred_at<cutoff;
    perform rt_monitor.record('journal_cleanup',case when remaining>0 then 'warning' else 'healthy' end,
        case when remaining=0 then clock_timestamp() end);
    update rt_monitor.observations set pending=remaining where component='journal_cleanup';
end;
$$;

create or replace function rt_monitor.record_journal_failure() returns void
language plpgsql security definer set search_path=pg_catalog as $$
begin
    perform rt_monitor.record('journal_cleanup','unavailable',null);
    update rt_monitor.observations set pending=null where component='journal_cleanup';
end;
$$;

create function rt_monitor.wal_configured() returns boolean
language sql stable set search_path=pg_catalog as $$
    select current_setting('archive_mode') in ('on','always') and
      (btrim(current_setting('archive_command')) not in ('','(disabled)')
        or btrim(current_setting('archive_library'))<>'')
$$;

create or replace function rt_monitor.observe_wal() returns void
language plpgsql security definer set search_path=pg_catalog as $$
declare info record;
begin
    select last_archived_time,last_failed_time into info from pg_catalog.pg_stat_archiver;
    perform rt_monitor.record('wal',case
        when not rt_monitor.wal_configured() then 'not_configured'
        when info.last_failed_time>coalesce(info.last_archived_time,'-infinity'::timestamptz) then 'warning'
        else 'not_verified' end,info.last_archived_time);
end;
$$;

drop function rt_monitor.snapshot(text);

create function rt_monitor.snapshot(session_id text)
returns table(component text,state text,observed_at timestamptz,last_success_at timestamptz, delayed bigint, failed bigint,
    pending bigint, wal_configured boolean)
language plpgsql security definer set search_path=pg_catalog as $$
declare employee text := rt_reviews.actor(session_id,true);
begin
    perform 1 from rt_access.principals p join rt_access.role_permissions rp on rp.role=p.role
      where p.user_id=employee and rp.permission='system.health.read' for share of rp;
    if not found then raise exception 'System health unavailable' using errcode='42501'; end if;

    return query select 'postgres'::text,'healthy'::text,statement_timestamp(),statement_timestamp(),null::bigint,null::bigint,null::bigint,null::boolean
    union all
    select components.key,
        case
          when components.key='wal' and not settings.wal_enabled then 'not_configured'
          when o.state is null then components.initial
          when o.observed_at<statement_timestamp()-components.fresh_for
            or (components.key<>'wal' and o.state='healthy'
                and o.last_success_at<statement_timestamp()-components.fresh_for) then 'stale'
          when components.key='wal' and o.state<>'warning' then 'not_verified'
          else o.state end,
        o.observed_at,o.last_success_at,o.delayed,o.failed,o.pending,
        case when components.key='wal' then settings.wal_enabled end
    from (values ('catalog','not_verified',interval '15 minutes'),
        ('document_pipeline','not_verified',interval '15 minutes'),
        ('evidence_cleanup','not_verified',interval '2 hours'),
        ('session_cleanup','not_verified',interval '2 hours'),
        ('journal_cleanup','not_verified',interval '2 hours'),
        ('backup','not_configured',interval '48 hours'),
        ('wal','not_verified',interval '2 hours')) components(key,initial,fresh_for)
    cross join (select rt_monitor.wal_configured() as wal_enabled) settings
    left join rt_monitor.observations o on o.component=components.key;
end;
$$;

revoke all on function rt_monitor.wal_configured(),rt_monitor.snapshot(text) from public;
grant execute on function rt_monitor.snapshot(text) to renttruth_staff_console;

commit;
