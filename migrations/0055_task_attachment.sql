-- Files a person attached to a task (ADR-0045): screenshots, mockups, logs, sample data.
--
-- **Part of the request, for the maker only.** Unlike `maker_screenshot`, a row here was written by the
-- person who filed the task. The maker reads the file in its sandbox; nothing that verifies reads this
-- table, and no evidence package points at it. What must be true still has to be a written criterion.
--
-- **Uploaded first, bound by the task.** An upload has no task yet: `engineering_task_id` is null until
-- the task's own transaction claims it. An upload nobody claims is deleted by the retention sweep.
--
-- **The bytes live in the object store** under `task-attachment/<organization_id>/<id>/file`. A bound
-- file is deleted some time after the task's last run ends; the row stays, with `pruned_at` set, so
-- the task can say that it had one.
--
-- Additive: one new table. Code that predates it never reads it.
create table task_attachment (
  id                       uuid primary key default gen_random_uuid(),
  organization_id          uuid not null references organization (id) on delete cascade,
  uploaded_by_principal_id uuid references principal (id) on delete set null,
  engineering_task_id      uuid references engineering_task (id) on delete cascade,
  -- The order the person attached them in. Null until bound.
  position                 integer,
  -- What the person called it, without control characters or a path. Display text, never a path.
  name                     text not null check (length(name) between 1 and 200),
  -- What the bytes are, decided by the server from the bytes. Never what the client claimed.
  media_type               text not null,
  sha256                   text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  bytes                    integer not null check (bytes > 0),
  created_at               timestamptz not null default now(),
  pruned_at                timestamptz,
  check ((engineering_task_id is null) = (position is null))
);

create index task_attachment_task_idx on task_attachment (engineering_task_id, position);
create index task_attachment_unbound_idx on task_attachment (organization_id, created_at) where engineering_task_id is null;
