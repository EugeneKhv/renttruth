begin;

create or replace function rt_access.replay_recovery(events jsonb, snapshot_at timestamptz) returns void
language plpgsql security definer set search_path = pg_catalog as $$
declare
    target text;
    changed_subjects text[];
begin
    if snapshot_at is null or events is null or jsonb_typeof(events) <> 'array' then
        raise exception 'Restore requires a snapshot timestamp and an event array' using errcode = '22023';
    end if;
    perform pg_advisory_xact_lock(hashtextextended('renttruth.auth.reset', 0));

    -- Membership in the restored snapshot is the boundary, including transactions
    -- whose event timestamps precede the snapshot but committed afterward.
    select array_agg(distinct e.subject_id) into changed_subjects
    from jsonb_to_recordset(events) as e(event_id uuid, subject_id text, action text)
    where e.action = 'restrict' and not exists (
        select 1 from rt_access.recovery_journal j where j.event_id = e.event_id
    );

    insert into rt_access.recovery_journal (event_id, subject_id, action, occurred_at)
    select e.event_id, e.subject_id, e.action, e.occurred_at
    from jsonb_to_recordset(events) as e(event_id uuid, subject_id text, action text, occurred_at timestamptz)
    on conflict do nothing;

    for target in select subject_id from rt_access.recovery_journal where action = 'erase' order by subject_id loop
        perform rt_access.purge_identity(target);
    end loop;
    delete from rt_access.recovery_journal r where r.action = 'restrict' and exists (
        select 1 from rt_access.recovery_journal e where e.action = 'erase' and e.subject_id = r.subject_id
    );

    -- Restoring an older credential or role never grants access on its own.
    update rt_access.principals p set role = 'user', status = 'blocked'
    where (p.role <> 'user' or p.status <> 'blocked') and p.user_id = any(changed_subjects);
    delete from rt_access.residency_assignments a where exists (
        select 1 from rt_access.principals p where p.user_id = a.user_id and p.status = 'blocked'
    );
    -- Keep the TOTP seed. Restored backup codes must never become valid again.
    update rt_auth."twoFactor" set "backupCodes" = 'revoked-after-restore'
    where "backupCodes" <> 'revoked-after-restore';
    delete from rt_auth.session;
    delete from rt_auth.verification;
end;
$$;

commit;
