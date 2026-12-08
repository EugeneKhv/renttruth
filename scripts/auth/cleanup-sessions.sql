-- Run hourly under the auth runtime role. Fail visibly on contention or timeout.
begin;

set local lock_timeout = '5s';
set local statement_timeout = '30s';

delete from rt_auth.session
where "expiresAt" <= current_timestamp - interval '6 days';

commit;
