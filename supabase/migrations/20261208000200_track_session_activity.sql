begin;

alter table rt_auth.session add column "lastSeenAt" timestamptz;

commit;
