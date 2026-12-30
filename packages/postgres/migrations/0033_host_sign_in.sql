-- Enid migration 0033: the owner signs in through the service that hosts the site (threat T-65).
-- Security-critical. Additive only: checks that allow two more values, and hold those values tighter
-- than the rest. Nothing the previous image uses goes.
--
--   auth_email_tokens.purpose  'host' and 'host_passkey': the owner's one-time way in from the hosting
--                              service, made with the owner secret. It names an existing account and
--                              no address, and lives five minutes at most (Enid Auth gives it one).
--   auth_sessions.method       the same two words. Staff only, and twelve hours at most.
--
-- As in 0029, the new checks are added NOT VALID and validated in 0034. Every row there is holds
-- them: until now no row could have either value.

set local lock_timeout = '5s';

-- Both tables at once or neither, as 0029: a sign-in takes them in turn.
do $$ begin
  for attempt in 1..50 loop
    begin
      lock table public.auth_sessions, public.auth_email_tokens in access exclusive mode nowait;
      return;
    exception when lock_not_available then
      perform pg_sleep(0.1);
    end;
  end loop;
  raise exception 'migration 0033 found its tables in use for 5 seconds; nothing was changed. Run it again when the site is quieter, or end the transaction that holds them (see pg_stat_activity)'
    using errcode = 'lock_not_available';
end $$;

alter table auth_sessions drop constraint auth_sessions_method_check;
alter table auth_sessions add constraint auth_sessions_method_check
  check (method in ('passkey', 'email', 'email_recovery', 'recovery_code', 'host', 'host_passkey')) not valid;
alter table auth_sessions add constraint auth_sessions_host check (
  method not in ('host', 'host_passkey') or (kind = 'staff' and expires_at <= created_at + interval '12 hours')) not valid;

alter table auth_email_tokens drop constraint auth_email_tokens_purpose_check;
alter table auth_email_tokens add constraint auth_email_tokens_purpose_check
  check (purpose in ('sign_in', 'sign_up', 'recovery', 'enroll', 'host', 'host_passkey')) not valid;
alter table auth_email_tokens drop constraint auth_email_tokens_shape;
alter table auth_email_tokens add constraint auth_email_tokens_shape check (
  (purpose in ('sign_in', 'recovery') and account_id is not null and email is not null and role is null)
  or (purpose = 'sign_up' and account_id is null and email is not null and role is null)
  or (purpose = 'enroll' and account_id is null and role is not null)
  or (purpose in ('host', 'host_passkey') and account_id is not null and email is null and role is null
      and expires_at <= created_at + interval '5 minutes')) not valid;
