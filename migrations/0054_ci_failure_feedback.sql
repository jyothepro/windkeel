-- Failing CI on a verified pull request becomes review feedback (ADR-0044).
--
-- A failed or timed-out check on the commit Windkeel verified is stored in `review_feedback` as
-- kind `ci_failure`, keyed by the check run, with the check's name as its author and the commit
-- in `state`. `notified_at` marks the failures Windkeel already told the pull request it will not
-- fix on its own, so it says so once.
--
-- Both changes are additive: the check widens, and the new column is null for every existing row.
-- **No object here is schema-qualified** (ADR-0024 §11).

alter table review_feedback drop constraint review_feedback_kind_check;
alter table review_feedback add constraint review_feedback_kind_check
  check (kind in ('review', 'review_comment', 'console_note', 'ci_failure'));

alter table review_feedback add column notified_at timestamptz;
