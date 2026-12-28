-- Fix review feedback on the same pull request (ADR-0043).
--
-- `engineering_run.follow_up` marks a follow-up run: the run it follows, the run whose branch it
-- writes, the pull request and the predecessor's recorded base commit. Null for every other run,
-- so existing rows and readers are unaffected.
--
-- `review_feedback` keeps every review and review comment a person left on a Windkeel pull
-- request, keyed by GitHub's id so a redelivered webhook is one row. A fix takes the rows no
-- earlier follow-up addressed and stamps them with the run that addresses them.
--
-- Both changes are additive. **No object here is schema-qualified** (ADR-0024 §11).

alter table engineering_run add column follow_up jsonb;

create table review_feedback (
  id                    uuid primary key default gen_random_uuid(),
  repository_id         uuid not null references repository (id) on delete cascade,
  pull_number           integer not null,
  engineering_run_id    uuid not null references engineering_run (id) on delete cascade,
  feedback_key          text not null,
  kind                  text not null check (kind in ('review', 'review_comment', 'console_note')),
  author                text not null,
  body                  text not null,
  path                  text,
  line                  integer,
  url                   text,
  state                 text,
  addressed_by_run_id   uuid references engineering_run (id) on delete set null,
  created_at            timestamptz not null default now()
);

create unique index review_feedback_key_idx on review_feedback (repository_id, pull_number, feedback_key);
create index review_feedback_open_idx on review_feedback (repository_id, pull_number) where addressed_by_run_id is null;
