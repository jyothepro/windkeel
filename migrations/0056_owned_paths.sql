-- A task may own a list of paths, and the verifier fails a change that leaves them (ADR-0046).
--
-- `owned_paths` is a JSON array of repository-relative paths; one ending in `/` is a directory and
-- everything under it, any other is one exact file. Null, the default, means the task is not held
-- to any. Only an item of a fanout batch can set it today.
--
-- Additive. One nullable column; code older than this file neither reads nor writes it.
--
-- No object here is schema-qualified (ADR-0024 §11).

alter table engineering_task
  add column owned_paths jsonb check (owned_paths is null or jsonb_typeof(owned_paths) = 'array');
