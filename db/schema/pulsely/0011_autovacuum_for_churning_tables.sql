-- Ch 19 §5: autovacuum per table. The default waits for 20% of a table to be dead (plus 50
-- rows); on a churning table that is a lot of bloat between vacuums. Measured in
-- labs/ch19/mvcc-ops.ts: three lifecycle UPDATEs grew a claims table 3.9× before any vacuum.
--
-- encounters churn by design (scheduled → note edited → signed → billed: a dead version per
-- step), and claims will (submitted → accepted → paid/denied, appeals) once they move here
-- (Ch 25–26). At 1,000,000 encounters the default lets 200,050 dead versions build up; at
-- 0.02 it is 20,050. ALTER TABLE … SET takes SHARE UPDATE EXCLUSIVE: writes continue.
ALTER TABLE encounters SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_analyze_scale_factor = 0.02);
ALTER TABLE claims SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_analyze_scale_factor = 0.02);
