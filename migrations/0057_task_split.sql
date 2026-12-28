-- Model-proposed splits: a big task becomes a batch of sub-tasks behind an approval
-- (#391 sub-task D, ADR-0047). Each sub-task owns paths, from 0056.
--
-- `engineering_task.split_mode` says whether a split may be proposed: `auto` (only when the task is
-- big), `propose` (ask the planner whatever the size) or `never`. `split_plan` is the one proposal a
-- task ever gets, whatever became of it.
--
-- `batch.parent_task_id` is unique so that an approval replayed after a crash finds the batch it
-- already made instead of making a second one.
--
-- Additive. Nullable or defaulted columns and one widened constraint; code older than this file
-- reads and writes neither the columns nor the new stop reason.
--
-- No object here is schema-qualified (ADR-0024 §11).

alter table engineering_task
  add column split_mode text not null default 'auto' check (split_mode in ('auto', 'propose', 'never')),
  add column split_plan jsonb;

alter table batch add column parent_task_id uuid unique references engineering_task (id);

-- A run that ended because its task was split. The run is CANCELLED: it did no work of its own.
alter table engineering_run drop constraint if exists engineering_run_stop_reason_check;
alter table engineering_run add constraint engineering_run_stop_reason_check
  check (stop_reason in (
    'spend_cap', 'wall_clock_cap', 'stuck', 'repair_cap', 'approval_expired', 'error', 'model_policy',
    'org_budget', 'split'
  ));
