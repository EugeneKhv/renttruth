begin;

create role renttruth_recovery_exporter nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
grant usage on schema rt_access to renttruth_recovery_exporter;

create table rt_access.recovery_journal (
    event_id uuid primary key default gen_random_uuid(),
    subject_id text not null check (subject_id ~ '^[A-Za-z0-9_-]{1,128}$'),
    action text not null check (action in ('erase', 'restrict')),
    occurred_at timestamptz not null default clock_timestamp()
);
create unique index recovery_journal_erasure_idx on rt_access.recovery_journal (subject_id) where action = 'erase';
create index recovery_journal_time_idx on rt_access.recovery_journal (occurred_at, event_id);
create index recovery_journal_restrict_idx on rt_access.recovery_journal (subject_id, occurred_at) where action = 'restrict';
grant select on rt_access.recovery_journal to renttruth_recovery_exporter;

create function rt_access.guard_last_admin() returns trigger
language plpgsql security definer set search_path = pg_catalog as $$
begin
    if old.role = 'admin' and old.status = 'active'
      and (tg_op = 'DELETE' or new.role <> 'admin' or new.status <> 'active') then
        perform pg_advisory_xact_lock(hashtextextended('renttruth.access.last-admin', 0));
        if not exists (
            select 1 from rt_access.principals p
            join rt_auth."user" u on u.id = p.user_id
            join rt_auth."twoFactor" f on f."userId" = p.user_id
            where p.user_id <> old.user_id and p.role = 'admin' and p.status = 'active'
              and u."emailVerified" and u."twoFactorEnabled" and f.verified
        ) then
            raise exception 'The last active administrator must be retained' using errcode = 'RT001';
        end if;
    end if;
    if tg_op = 'DELETE' then return old; end if;
    return new;
end;
$$;

create trigger guard_last_admin before delete or update of role, status on rt_access.principals
    for each row execute function rt_access.guard_last_admin();

create function rt_access.journal_principal_change() returns trigger
language plpgsql security definer set search_path = pg_catalog as $$
begin
    if old.role <> new.role or (old.status <> new.status and new.status = 'blocked') then
        insert into rt_access.recovery_journal (subject_id, action) values (new.user_id, 'restrict');
    end if;
    return new;
end;
$$;

create trigger journal_principal_change after update of role, status on rt_access.principals
    for each row execute function rt_access.journal_principal_change();

create function rt_access.journal_credential_change() returns trigger
language plpgsql security definer set search_path = pg_catalog as $$
begin
    if tg_table_name = 'user' then
        if coalesce(old."twoFactorEnabled", false) <> coalesce(new."twoFactorEnabled", false) then
            insert into rt_access.recovery_journal (subject_id, action) values (new.id, 'restrict');
        end if;
    elsif old.password is distinct from new.password and new."providerId" = 'credential' then
        insert into rt_access.recovery_journal (subject_id, action) values (new."userId", 'restrict');
    end if;
    return new;
end;
$$;

create trigger journal_factor_change after update of "twoFactorEnabled" on rt_auth."user"
    for each row execute function rt_access.journal_credential_change();
create trigger journal_password_change after update of password on rt_auth.account
    for each row execute function rt_access.journal_credential_change();

-- Server-only implementation used by self-erasure, maintenance and offline restore.
create function rt_access.purge_identity(target text) returns boolean
language plpgsql security definer set search_path = pg_catalog as $$
begin
    perform 1 from rt_auth."user" where id = target for update;
    if not found then return false; end if;

    delete from rt_auth.verification v
    where v.value = target or v.identifier in (
      select '2fa-attempts-' || p.identifier from rt_auth.verification p
      where p.value = target and p.identifier like '2fa-%'
    );

    -- Retain the deployment-wide, one-time bootstrap marker without its subject.
    update rt_access.security_events set target_user_id = ''
    where target_user_id = target and action = 'bootstrap-admin';
    delete from rt_access.security_events where target_user_id = target;
    delete from rt_access.recovery_journal where subject_id = target and action = 'restrict';
    insert into rt_access.recovery_journal(subject_id, action) values (target, 'erase') on conflict do nothing;

    -- Cascades remove credentials, sessions, TOTP, roles and case assignments.
    delete from rt_auth."user" where id = target;
    return true;
end;
$$;

create function rt_access.erase_account(initiating_session_id text, owner_quota_key text) returns boolean
language plpgsql security definer set search_path = pg_catalog as $$
declare
    target text;
begin
    if owner_quota_key is null or owner_quota_key !~ '^[a-f0-9]{64}$' then
        raise exception 'Invalid erasure parameters' using errcode = '22023';
    end if;
    select s."userId" into target
    from rt_auth.session s
    join rt_auth."user" u on u.id = s."userId"
    join rt_access.principals p on p.user_id = s."userId"
    left join rt_access.session_assurance a on a.session_id = s.id
    where s.id = initiating_session_id and s."expiresAt" > clock_timestamp()
      and p.status = 'active' and u."emailVerified"
      and (not coalesce(u."twoFactorEnabled", false) or a.method is not null)
      and (p.role = 'user' or (a.method = 'totp' and coalesce(u."twoFactorEnabled", false)
        and s."createdAt" > clock_timestamp() - interval '8 hours'));
    if not found then return false; end if;

    delete from rt_auth."rateLimit" where key like 'account:private:%:' || owner_quota_key;
    return rt_access.purge_identity(target);
end;
$$;

create function rt_access.prune_unverified_accounts() returns void
language plpgsql security definer set search_path = pg_catalog as $$
declare
    target text;
begin
    perform pg_advisory_xact_lock(hashtextextended('renttruth.auth.reset', 0));
    for target in select u.id from rt_auth."user" u join rt_access.principals p on p.user_id = u.id
      where not u."emailVerified" and u."createdAt" < now() - interval '7 days' and p.role = 'user'
      for update of u
    loop
        perform rt_access.purge_identity(target);
    end loop;
end;
$$;

-- Migration-owner operation for an offline restored database only.
create function rt_access.replay_recovery(events jsonb, snapshot_at timestamptz) returns void
language plpgsql security definer set search_path = pg_catalog as $$
declare
    target text;
begin
    if snapshot_at is null or events is null or jsonb_typeof(events) <> 'array' then
        raise exception 'Restore requires a snapshot timestamp and an event array' using errcode = '22023';
    end if;
    perform pg_advisory_xact_lock(hashtextextended('renttruth.auth.reset', 0));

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
    where (p.role <> 'user' or p.status <> 'blocked') and exists (
        select 1 from rt_access.recovery_journal e where e.action = 'restrict'
          and e.subject_id = p.user_id and e.occurred_at > snapshot_at
    );
    delete from rt_access.residency_assignments a where exists (
        select 1 from rt_access.principals p where p.user_id = a.user_id and p.status = 'blocked'
    );
    delete from rt_auth.session;
    delete from rt_auth.verification;
end;
$$;

revoke all on function rt_access.guard_last_admin(), rt_access.journal_principal_change(),
    rt_access.journal_credential_change(), rt_access.purge_identity(text), rt_access.erase_account(text, text),
    rt_access.prune_unverified_accounts(), rt_access.replay_recovery(jsonb, timestamptz) from public;
revoke delete on rt_auth."user" from renttruth_auth_runtime;
grant execute on function rt_access.erase_account(text, text), rt_access.prune_unverified_accounts()
    to renttruth_auth_runtime;

commit;
