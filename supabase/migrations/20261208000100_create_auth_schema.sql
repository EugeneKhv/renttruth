begin;

create role renttruth_auth_runtime nologin nosuperuser nocreatedb nocreaterole
    noinherit noreplication nobypassrls;

create schema rt_auth;
revoke all on schema rt_auth from public;
grant usage on schema rt_auth to renttruth_auth_runtime;

-- Generated from the Better Auth 1.7.30 PostgreSQL configuration with TOTP
-- and database-backed rate limiting. The migration role owns all objects.
create table rt_auth."user" (
    id text primary key,
    name text not null,
    email text not null unique,
    "emailVerified" boolean not null,
    image text,
    "createdAt" timestamptz not null default current_timestamp,
    "updatedAt" timestamptz not null default current_timestamp,
    "twoFactorEnabled" boolean
);

create table rt_auth.session (
    id text primary key,
    "expiresAt" timestamptz not null,
    token text not null unique,
    "createdAt" timestamptz not null default current_timestamp,
    "updatedAt" timestamptz not null,
    "ipAddress" text,
    "userAgent" text,
    "userId" text not null references rt_auth."user" (id) on delete cascade
);

create table rt_auth.account (
    id text primary key,
    "accountId" text not null,
    "providerId" text not null,
    "userId" text not null references rt_auth."user" (id) on delete cascade,
    "accessToken" text,
    "refreshToken" text,
    "idToken" text,
    "accessTokenExpiresAt" timestamptz,
    "refreshTokenExpiresAt" timestamptz,
    scope text,
    password text,
    "createdAt" timestamptz not null default current_timestamp,
    "updatedAt" timestamptz not null
);

create table rt_auth.verification (
    id text primary key,
    identifier text not null,
    value text not null,
    "expiresAt" timestamptz not null,
    "createdAt" timestamptz not null default current_timestamp,
    "updatedAt" timestamptz not null default current_timestamp
);

create table rt_auth."twoFactor" (
    id text primary key,
    secret text not null,
    "backupCodes" text not null,
    "userId" text not null references rt_auth."user" (id) on delete cascade,
    verified boolean,
    "failedVerificationCount" integer,
    "lockedUntil" timestamptz
);

create table rt_auth."rateLimit" (
    id text primary key,
    key text not null unique,
    count integer not null,
    "lastRequest" bigint not null
);

create index "session_userId_idx" on rt_auth.session ("userId");
create index "account_userId_idx" on rt_auth.account ("userId");
create index verification_identifier_idx on rt_auth.verification (identifier);
create index "twoFactor_secret_idx" on rt_auth."twoFactor" (secret);
create index "twoFactor_userId_idx" on rt_auth."twoFactor" ("userId");

revoke all on all tables in schema rt_auth from public;
grant select, insert, update, delete on table
    rt_auth."user", rt_auth.session, rt_auth.account,
    rt_auth.verification, rt_auth."twoFactor", rt_auth."rateLimit"
to renttruth_auth_runtime;

commit;
