-- Enid migration 0034: validates the constraints 0033 added NOT VALID (threat T-65).
--
-- Its own transaction: VALIDATE CONSTRAINT scans a table under SHARE UPDATE EXCLUSIVE, which does
-- not block writes.

set local lock_timeout = '5s';

alter table auth_sessions validate constraint auth_sessions_method_check;
alter table auth_sessions validate constraint auth_sessions_host;
alter table auth_email_tokens validate constraint auth_email_tokens_purpose_check;
alter table auth_email_tokens validate constraint auth_email_tokens_shape;
