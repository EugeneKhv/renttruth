-- Run in a maintenance window with registration and verification traffic
-- stopped and in-flight auth requests drained.
begin;

set local lock_timeout = '5s';
set local statement_timeout = '30s';

select rt_access.prune_unverified_accounts();

delete from rt_auth.verification
where "expiresAt" < current_timestamp;

delete from rt_auth."rateLimit"
where "lastRequest" < floor(extract(epoch from current_timestamp - interval '1 day') * 1000)::bigint;

commit;
