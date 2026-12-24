-- Enid migration 0032: connections between sites (M4-9; SPEC §11.4; threat T-22). Security-critical.
-- Additive only: columns on links (0001), which nothing has written to until now, and two checks.
--
--   links.request_id    Names these exact terms on both sites. An answer to other terms has another id.
--   links.asked_by      Which side asked, "us" or "peer"; asked_at when.
--   links.peer_name     What the other site calls itself: its own words, never proof of anything.
--   links.peer_actions  What this site may call there, as that site describes it. links.scopes stays
--                       what that site may call here.
--   links.ended_by      Which side ended it; revoked_at says when.
--   links.told_at       When the other site last took this site's news of it.
--   links.asks, asks_since   Requests from that site in the 24 hours from asks_since (the limit).
--
-- The trigger holds what the service promises, whatever code writes here: terms are fixed for a
-- request, only a waiting request becomes active, and what is over comes back only as a new request.
-- One row per other site is kept, so the exchanges that name it stay with it; the audit log has the history.

set local lock_timeout = '5s';

alter table links
  add column request_id   uuid,
  add column asked_by     text check (asked_by in ('us', 'peer')),
  add column asked_at     timestamptz not null default now(),
  add column peer_name    text check (length(peer_name) between 1 and 120 and peer_name !~ '[\u0001-\u001f\u007f-\u009f]'),
  add column peer_actions jsonb not null default '[]'::jsonb check (jsonb_typeof(peer_actions) = 'array'),
  add column ended_by     text check (ended_by in ('us', 'peer')),
  add column told_at      timestamptz,
  add column asks         int not null default 0 check (asks >= 0),
  add column asks_since   timestamptz;

-- Constraints and not the trigger: they are checked after row-level security, so a row for another
-- organization is refused as that. Not validated: no row is older than this, and nothing is scanned.
alter table links
  add constraint links_names_request check (request_id is not null and asked_by is not null) not valid,
  -- 365 days in hours, and the minute two sites' clocks may differ: '365 days' counts calendar days.
  add constraint links_at_most_a_year check (expires_at <= asked_at + interval '8760 hours 1 minute') not valid,
  add constraint links_at_most_50_actions check (cardinality(scopes) <= 50 and jsonb_array_length(peer_actions) <= 50) not valid,
  add constraint links_live_is_approved check (status <> 'active' or (approved_at is not null and approved_by is not null)) not valid;

-- What is live or waits, found whatever the number that is over; and the newest of what is over.
create index links_open on links (project_id, expires_at) where status in ('requested', 'active');
create index links_newest on links (project_id, asked_at desc, id desc);

create function enid.links_guard() returns trigger language plpgsql as $$
begin
  -- A connection starts as a request: nobody inserts one that is already live.
  if tg_op = 'INSERT' then
    if new.status <> 'requested' then
      raise exception 'a connection starts as a request (status requested), and is approved after it';
    end if;
  else
    if new.id <> old.id or new.org_id <> old.org_id or new.project_id <> old.project_id or new.peer <> old.peer then
      raise exception 'a connection stays with its site: make another for another site';
    end if;
    if new.request_id is distinct from old.request_id then
      if new.status <> 'requested' or new.approved_at is not null then
        raise exception 'new terms are a new request, which waits to be approved';
      end if;
      if old.status = 'active' and old.expires_at > now() then
        raise exception 'the connection with % is live: end it before asking for other terms', old.peer;
      end if;
    else
      if new.scopes <> old.scopes or new.data_classes <> old.data_classes or new.expires_at <> old.expires_at
         or new.peer_actions <> old.peer_actions or new.asked_by is distinct from old.asked_by or new.asked_at <> old.asked_at then
        raise exception 'the terms of a connection are fixed: ask again to change them';
      end if;
      if new.status <> old.status
         and not (old.status = 'requested' and new.status = 'active')
         and not (old.status in ('requested', 'active') and new.status in ('revoked', 'expired')) then
        raise exception 'a connection goes from requested to active to over, and never back';
      end if;
    end if;
  end if;
  return new;
end $$;
create trigger links_guard before insert or update on links for each row execute function enid.links_guard();
create trigger links_no_delete before delete on links for each row execute function enid.forbid_mutation();
