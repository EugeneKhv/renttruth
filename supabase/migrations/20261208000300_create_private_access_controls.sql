begin;

create role renttruth_access_operator nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
create schema rt_access;
revoke all on schema rt_access from public;
grant usage on schema rt_access to renttruth_auth_runtime, renttruth_access_operator;

create table rt_access.principals (
    user_id text primary key references rt_auth."user"(id) on delete cascade,
    role text not null default 'user' check (role in ('user', 'moderator', 'admin')),
    status text not null default 'active' check (status in ('active', 'blocked'))
);

create table rt_access.role_permissions (
    role text not null check (role in ('user', 'moderator', 'admin')),
    permission text not null check (permission in ('moderation.queue', 'accounts.manage', 'security.audit.read')),
    primary key (role, permission)
);

insert into rt_access.role_permissions values
    ('moderator', 'moderation.queue'),
    ('admin', 'accounts.manage'),
    ('admin', 'security.audit.read');

create table rt_access.residency_assignments (
    case_id uuid not null,
    user_id text not null references rt_access.principals(user_id) on delete cascade,
    primary key (user_id, case_id)
);

create table rt_access.session_assurance (
    session_id text primary key references rt_auth.session(id) on delete cascade,
    method text not null check (method in ('totp', 'backup')),
    verified_at timestamptz not null default clock_timestamp(),
    reauth_at timestamptz
);

create table rt_access.security_events (
    id bigint generated always as identity primary key,
    occurred_at timestamptz not null default clock_timestamp(),
    actor_source text not null check (actor_source in ('account', 'operator')),
    actor_login name,
    target_user_id text not null,
    action text not null check (action in (
        'bootstrap-admin', 'set-role', 'block', 'unblock', 'recover-staff',
        'totp-setup', 'totp-enabled', 'totp-disabled', 'totp-sign-in', 'backup-sign-in', 'staff-reauth', 'password-changed'
    )),
    previous_role text check (previous_role in ('user', 'moderator', 'admin')),
    new_role text check (new_role in ('user', 'moderator', 'admin')),
    check ((actor_source = 'operator') = (actor_login is not null))
);

create unique index security_events_first_admin_idx on rt_access.security_events (action)
    where action = 'bootstrap-admin';
create index security_events_recent_idx on rt_access.security_events (occurred_at desc, id desc);
create index security_events_target_idx on rt_access.security_events (target_user_id, occurred_at desc);
create unique index "twoFactor_userId_unique_idx" on rt_auth."twoFactor" ("userId");

lock table rt_auth."user" in share row exclusive mode;
insert into rt_access.principals (user_id) select id from rt_auth."user";

create function rt_access.provision_user() returns trigger
language plpgsql security definer set search_path = pg_catalog as $$
begin
    insert into rt_access.principals (user_id) values (new.id);
    return new;
end;
$$;

create trigger provision_user after insert on rt_auth."user"
    for each row execute function rt_access.provision_user();

create function rt_access.cap_staff_session() returns trigger
language plpgsql security definer set search_path = pg_catalog as $$
begin
    if exists (select 1 from rt_access.principals where user_id = new."userId" and role <> 'user') then
        new."expiresAt" := least(new."expiresAt", new."createdAt" + interval '8 hours');
    end if;
    return new;
end;
$$;

create trigger cap_staff_session before insert or update of "expiresAt", "createdAt" on rt_auth.session
    for each row execute function rt_access.cap_staff_session();

create function rt_access.factor_changed() returns trigger
language plpgsql security definer set search_path = pg_catalog as $$
begin
    if coalesce(old."twoFactorEnabled", false) <> coalesce(new."twoFactorEnabled", false) then
        delete from rt_auth.session where "userId" = new.id;
        delete from rt_auth.verification where value = new.id;
        insert into rt_access.security_events (actor_source, target_user_id, action)
        values ('account', new.id, case when new."twoFactorEnabled" then 'totp-enabled' else 'totp-disabled' end);
    end if;
    return new;
end;
$$;

create trigger factor_changed after update of "twoFactorEnabled" on rt_auth."user"
    for each row execute function rt_access.factor_changed();

create function rt_access.password_changed() returns trigger
language plpgsql security definer set search_path = pg_catalog as $$
begin
    if old.password is distinct from new.password and new."providerId" = 'credential' then
        delete from rt_auth.verification where value = new."userId";
        insert into rt_access.security_events (actor_source, target_user_id, action)
        values ('account', new."userId", 'password-changed');
    end if;
    return new;
end;
$$;

create trigger password_changed after update of password on rt_auth.account
    for each row execute function rt_access.password_changed();

create function rt_access.complete_factor(session_token text, factor_method text) returns boolean
language plpgsql security definer set search_path = pg_catalog as $$
declare
    subject record;
begin
    select s.id, s."userId", p.role into subject
    from rt_auth.session s join rt_access.principals p on p.user_id = s."userId"
    join rt_auth."user" u on u.id = p.user_id
    where s.token = session_token and s."expiresAt" > now() and p.status = 'active'
      and u."emailVerified" and u."twoFactorEnabled"
      and (factor_method = 'totp' or (factor_method = 'backup' and p.role = 'user'));
    if not found then return false; end if;
    insert into rt_access.session_assurance(session_id, method) values (subject.id, factor_method);
    insert into rt_access.security_events (actor_source, target_user_id, action)
    values ('account', subject."userId", case when factor_method = 'totp' then 'totp-sign-in' else 'backup-sign-in' end);
    return true;
end;
$$;

create function rt_access.record_reauth(current_session_id text) returns boolean
language plpgsql security definer set search_path = pg_catalog as $$
declare
    target text;
begin
    update rt_access.session_assurance a set reauth_at = clock_timestamp()
    from rt_auth.session s join rt_access.principals p on p.user_id = s."userId"
    where a.session_id = current_session_id and s.id = a.session_id and a.method = 'totp'
      and p.status = 'active' and p.role = 'admin'
      and s."expiresAt" > now() and s."createdAt" > now() - interval '8 hours'
    returning s."userId" into target;
    if not found then return false; end if;
    insert into rt_access.security_events (actor_source, target_user_id, action)
    values ('account', target, 'staff-reauth');
    return true;
end;
$$;

create function rt_access.record_setup(target text) returns void
language sql security definer set search_path = pg_catalog as $$
    insert into rt_access.security_events (actor_source, target_user_id, action)
    values ('account', target, 'totp-setup');
$$;

create function rt_access.recent_events()
returns table (occurred_at timestamptz, action text, actor_source text)
language sql stable security definer set search_path = pg_catalog as $$
    select e.occurred_at, e.action, e.actor_source from rt_access.security_events e
    order by e.occurred_at desc, e.id desc limit 25;
$$;

create function rt_access.operator_change(operation text, email_address text, desired_role text default null)
returns void language plpgsql security definer set search_path = pg_catalog as $$
declare
    subject record;
    next_role text;
    next_status text;
begin
    if operation is null or operation not in ('bootstrap-admin', 'set-role', 'block', 'unblock', 'recover-staff')
        or (operation = 'set-role' and (desired_role is null or desired_role not in ('user', 'moderator', 'admin')))
        or (operation <> 'set-role' and desired_role is not null) then
        raise exception 'Invalid operator operation' using errcode = '22023';
    end if;
    perform pg_advisory_xact_lock(hashtextextended('renttruth.auth.reset', 0));
    select p.*, u."emailVerified", u."twoFactorEnabled" into subject
    from rt_access.principals p join rt_auth."user" u on u.id = p.user_id
    where u.email = lower(trim(email_address)) for update of p;
    if not found then raise exception 'Account not found' using errcode = '22023'; end if;

    next_role := case operation when 'bootstrap-admin' then 'admin' when 'set-role' then desired_role
        when 'recover-staff' then 'user' else subject.role end;
    next_status := case when operation in ('block', 'recover-staff') then 'blocked'
        when operation = 'unblock' then 'active' else subject.status end;

    if operation = 'bootstrap-admin' and exists (
        select 1 from rt_access.security_events where action = 'bootstrap-admin'
    ) then raise exception 'First administrator already bootstrapped' using errcode = '22023'; end if;
    if operation = 'set-role' and next_role = 'admin' and not exists (
        select 1 from rt_access.security_events where action = 'bootstrap-admin'
    ) then raise exception 'Bootstrap the first administrator first' using errcode = '22023'; end if;
    if operation in ('bootstrap-admin', 'set-role') and next_role <> 'user' and (
        subject.status <> 'active' or not subject."emailVerified" or not coalesce(subject."twoFactorEnabled", false)
        or not exists (select 1 from rt_auth."twoFactor" where "userId" = subject.user_id and verified)
    ) then raise exception 'Staff requires active, verified email and TOTP' using errcode = '22023'; end if;
    if operation = 'recover-staff' and subject.role = 'user' then
        raise exception 'Recovery requires a staff account' using errcode = '22023';
    end if;
    if operation <> 'bootstrap-admin' and next_role = subject.role and next_status = subject.status then return; end if;

    update rt_access.principals set role = next_role, status = next_status where user_id = subject.user_id;
    delete from rt_auth.session where "userId" = subject.user_id;
    delete from rt_auth.verification where value = subject.user_id;
    if operation = 'recover-staff' then
        update rt_auth."user" set "twoFactorEnabled" = false where id = subject.user_id;
        delete from rt_auth."twoFactor" where "userId" = subject.user_id;
        delete from rt_access.residency_assignments where user_id = subject.user_id;
    end if;
    insert into rt_access.security_events (actor_source, actor_login, target_user_id, action, previous_role, new_role)
    values ('operator', session_user, subject.user_id, operation, subject.role, next_role);
end;
$$;

revoke all on all functions in schema rt_access from public;
grant select on rt_access.principals, rt_access.role_permissions, rt_access.session_assurance to renttruth_auth_runtime;
grant execute on function rt_access.complete_factor(text, text), rt_access.record_reauth(text),
    rt_access.record_setup(text), rt_access.recent_events() to renttruth_auth_runtime;
grant execute on function rt_access.operator_change(text, text, text) to renttruth_access_operator;

commit;
