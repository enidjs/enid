-- Enid migration 0018: validates the constraints 0017 added NOT VALID (M4-7; threat T-19).
--
-- Its own transaction: VALIDATE CONSTRAINT scans the table under SHARE UPDATE EXCLUSIVE, which
-- does not block appends, so audited calls go on while it runs. Every row 0017 found holds no
-- call key and a hash version of 1 or 2, so each constraint holds.

set local lock_timeout = '5s';

alter table audit_log validate constraint audit_log_call_key_shape;
alter table audit_log validate constraint audit_log_call_key_versioned;
alter table audit_log validate constraint audit_log_hash_version_known;
