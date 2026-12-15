-- Line comments on a run's diff: guidance tied to a place in the candidate (ADR-0023 §8).
--
-- Additive. A person reading a live run's diff can comment on one line, or a range of lines, of
-- one file; the comment is ordinary guidance with a place attached, and the maker hears it at the
-- next turn boundary like any other message. Older code never reads the column and keeps working:
-- a row it writes has no anchor, which is exactly a message about the whole change.
--
-- `anchor` is `{ path, line?, endLine?, excerpt?, candidateSha? }`, validated by ingress before it
-- is written. It shapes the maker only: the verifier never reads guidance, and a comment does not
-- change the criteria the run is judged against.
--
-- No object here is schema-qualified (ADR-0024 §11).
alter table run_guidance add column anchor jsonb
  check (anchor is null or (jsonb_typeof(anchor) = 'object' and anchor ? 'path'));
