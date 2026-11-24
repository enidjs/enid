-- Enid migration 0006: uploaded files (BUILD_PLAN M3-6; threat T-31).
--
-- An upload is decoded and re-encoded by the application (server/uploads.ts) before it gets here;
-- this table keeps the re-encoded bytes, by the SHA-256 of those bytes. A row is written once and
-- never changes: no update grant, no delete grant (removal is the maintenance role's retention
-- job). Storing is not publishing: a file is served only once a version has an asset node for it.
--
-- The checks repeat the application's limits, so a row that skipped them cannot be stored: a
-- 64-character lowercase hex hash, a raster image type, at most 10 MB, at most 4096 pixels a side.

create table blobs (
  org_id        uuid not null references orgs(id),
  project_id    uuid not null references projects(id),
  sha256        text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  content_type  text not null check (content_type in ('image/jpeg', 'image/png', 'image/webp', 'image/avif')),
  bytes         bytea not null check (octet_length(bytes) between 1 and 10485760),
  width         int not null check (width between 1 and 4096),
  height        int not null check (height between 1 and 4096),
  created_at    timestamptz not null default now(),
  primary key (project_id, sha256)
);

alter table blobs enable row level security;
alter table blobs force row level security;
create policy org_isolation on blobs using (org_id = enid.current_org()) with check (org_id = enid.current_org());
grant select, insert on blobs to enid_app;
