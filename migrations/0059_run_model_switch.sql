-- Switching a run's maker model while it works (ADR-0049, amending ADR-0011 §2, ADR-0026 §4 and
-- ADR-0027 §2). Additive: one new table; older code never reads it and runs exactly as before.
--
-- A row is an intent, like a take over or a guidance message (ADR-0023 §2): the API records it and
-- answers 202, and the factory acts on it between maker turns, never during one. `requested` is
-- what the person asked for; `to_maker` is what it resolved to when it was applied.
--
-- The state is derived, never stored, as `run_guidance` does it: applied, refused (with a reason),
-- replaced by a later request, or still pending.
--
-- `agent_run_id` is the new model's first turn. An applied row without one is a switch whose
-- session has not started, so a delivery that stops in between starts it exactly once.
-- `base_revision` is the commit the run's first session started from, so the new session's diff is
-- the whole change and not only its own part.
--
-- **No object here is schema-qualified** (ADR-0024 §11).

create table run_model_switch (
  id                  uuid primary key default gen_random_uuid(),
  seq                 bigint generated always as identity,
  engineering_run_id  uuid not null references engineering_run (id),
  actor               text not null,
  actor_principal_id  uuid references principal (id) on delete set null,
  requested           jsonb not null check (jsonb_typeof(requested) = 'object'),
  requested_at        timestamptz not null default now(),
  applied_at          timestamptz,
  from_maker          jsonb,
  to_maker            jsonb,
  base_revision       text,
  agent_run_id        uuid references agent_run (id),
  refused_reason      text,
  replaced_at         timestamptz
);

create index run_model_switch_run_idx on run_model_switch (engineering_run_id, seq);
-- At most one request waits per run; a newer one replaces it.
create unique index run_model_switch_pending_idx on run_model_switch (engineering_run_id)
  where applied_at is null and refused_reason is null and replaced_at is null;
