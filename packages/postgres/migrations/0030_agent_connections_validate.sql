-- Enid migration 0030: validates the constraints 0029 added NOT VALID (R1-2; threat T-19).
--
-- Its own transaction: VALIDATE CONSTRAINT scans a table under SHARE UPDATE EXCLUSIVE, which does
-- not block writes. No row 0029 found was by a connected agent, so each constraint holds.

set local lock_timeout = '5s';

alter table operator_tokens validate constraint operator_tokens_connection;
alter table change_sets validate constraint change_sets_actor_type_check;
alter table change_sets validate constraint change_sets_token_actor;
alter table change_sets validate constraint change_sets_delegate_tainted;
alter table watches validate constraint watches_author_type_check;
alter table backend_operations validate constraint backend_operations_actor_type_check;
alter table audit_log validate constraint audit_log_acting_for_delegate;
alter table audit_log validate constraint audit_log_acting_for_versioned;
alter table audit_log validate constraint audit_log_hash_version_known;
