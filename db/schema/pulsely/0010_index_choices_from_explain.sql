-- pulsely:no-transaction
-- Ch 19 (ADR-019a): the index set chosen from EXPLAIN, for the statements pg_stat_statements
-- ranked highest under a production-shaped load (labs/ch19/index-from-explain.ts).
--
-- CONCURRENTLY: each build takes two table scans but never blocks writes. CONCURRENTLY
-- can't run in a transaction block, hence the marker above (src/db/migrate.ts runs this file
-- statement by statement). A failed concurrent build leaves an INVALID index behind, so every
-- CREATE is preceded by DROP … IF EXISTS: a re-run rebuilds instead of skipping a broken index.
-- The runner's lock_timeout (5 s) applies to every statement: a step that can't get its lock
-- fails fast instead of queueing every query behind it.

-- 0009 added the FK NOT VALID; checking existing rows takes SHARE UPDATE EXCLUSIVE (writes go on)
ALTER TABLE encounters VALIDATE CONSTRAINT encounters_created_by_fkey;

-- #1/#3/#4 (timeline, care-team list, page 2): ESR. Equality (patient_id), then the sort
-- (created_at) with its tie-break (public_id). Scanned in either direction (oldest, new).
DROP INDEX CONCURRENTLY IF EXISTS encounters_patient_created_idx;
CREATE INDEX CONCURRENTLY encounters_patient_created_idx ON encounters (patient_id, created_at, public_id);

-- #5 (the GraphQL worklist): only OPEN encounters, about 3% of the rows. A partial index is used only
-- when the query's predicate implies its own; the store's query states exactly this IN-list.
DROP INDEX CONCURRENTLY IF EXISTS encounters_open_idx;
CREATE INDEX CONCURRENTLY encounters_open_idx ON encounters (patient_id, scheduled_for, public_id) WHERE status IN ('scheduled', 'arrived', 'in-progress');

-- #2 (note search): NO index. A GIN over to_tsvector('english', note) was built and measured
-- (ADR-019a): the planner never chose it for Pulsely's care-team-scoped search (walking the
-- patients' notes through the composite above is cheaper), so it would be pure write tax.
-- It is what a population-wide search needs (measured 57 ms vs a 1.8 s scan): adopt it with
-- that search (Ch 22 decides Postgres FTS vs a search engine, ADR-022).

-- (patient_id) is a prefix of the composite, which serves every patient_id lookup it served
-- (including the FK checks from patients): keeping it would be a write tax with no reader.
DROP INDEX CONCURRENTLY IF EXISTS encounters_patient_id_idx;
