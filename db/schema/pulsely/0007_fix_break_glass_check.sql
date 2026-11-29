-- Ch 16: a fix, as a NEW migration (0006 is already applied somewhere: an applied
-- migration is never edited). Found by labs/ch16/time-modeling.ts:
--
--   CHECK (access_type <> 'break_glass' OR length(justification) >= 10)
--
-- accepted a break-glass row with NO justification: length(NULL) is NULL, so the
-- predicate is FALSE OR UNKNOWN = UNKNOWN, and a CHECK passes on UNKNOWN (it rejects
-- only FALSE). Ch 15's three-valued logic, written into my own schema.
ALTER TABLE chart_access_audit
  DROP CONSTRAINT chart_access_audit_break_glass_check,
  ADD CONSTRAINT chart_access_audit_break_glass_check
    CHECK (access_type <> 'break_glass' OR (justification IS NOT NULL AND length(justification) >= 10));
