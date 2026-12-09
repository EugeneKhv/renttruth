-- Run hourly under the session janitor role. Fail visibly on contention or timeout.
begin;

set local lock_timeout = '5s';
set local statement_timeout = '30s';

select rt_monitor.cleanup_sessions();

commit;
