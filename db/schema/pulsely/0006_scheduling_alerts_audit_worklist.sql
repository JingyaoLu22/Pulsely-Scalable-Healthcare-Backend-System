-- Ch 16: finite inventory, append-only streams, and the first read-side projection.

-- appointment_slots: EXPAND towards a provider FK and an explicit booking state
ALTER TABLE appointment_slots
  ADD COLUMN provider_ref      BIGINT,                              -- → providers.id (surrogate); provider_id TEXT is the legacy handle
  ADD COLUMN status            TEXT    NOT NULL DEFAULT 'open',
  ADD COLUMN booked_patient_id BIGINT,
  ADD COLUMN version           INTEGER NOT NULL DEFAULT 1,          -- optimistic concurrency for booking (Ch 17)
  ADD COLUMN deleted_at        TIMESTAMPTZ;
ALTER TABLE appointment_slots
  ADD CONSTRAINT appointment_slots_provider_ref_fkey FOREIGN KEY (provider_ref) REFERENCES providers (id) ON DELETE RESTRICT,
  ADD CONSTRAINT appointment_slots_booked_patient_id_fkey FOREIGN KEY (booked_patient_id) REFERENCES patients (id) ON DELETE RESTRICT,
  ADD CONSTRAINT appointment_slots_status_check CHECK (status IN ('open', 'held', 'booked', 'cancelled')),
  -- booked ⇔ a patient: the status is the truth, the pointer can't contradict it
  ADD CONSTRAINT appointment_slots_booking_consistency_check CHECK ((status = 'booked') = (booked_patient_id IS NOT NULL));
-- BACKFILL + SYNC from the legacy handle (CONTRACT later: provider_ref NOT NULL, drop provider_id)
UPDATE appointment_slots s SET provider_ref = p.id FROM providers p WHERE p.handle = s.provider_id AND s.provider_ref IS NULL;
CREATE FUNCTION appointment_slots_provider_sync() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  IF NEW.provider_ref IS NULL THEN
    SELECT id INTO NEW.provider_ref FROM providers WHERE handle = NEW.provider_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER appointment_slots_provider_sync_trg
  BEFORE INSERT OR UPDATE OF provider_id ON appointment_slots
  FOR EACH ROW EXECUTE FUNCTION appointment_slots_provider_sync();
-- ACCESS_PATTERNS #7: open slots by provider and time; the index holds live, open rows only
CREATE INDEX appointment_slots_open_idx ON appointment_slots (provider_ref, starts_at) WHERE deleted_at IS NULL AND status = 'open';

-- Alerts: append-only, per provider; grows forever → partitioned by month from day one (§8)
CREATE TABLE alerts (
  id              BIGINT      GENERATED ALWAYS AS IDENTITY,
  provider_id     BIGINT      NOT NULL,
  kind            TEXT        NOT NULL,
  payload         JSONB       NOT NULL DEFAULT '{}',        -- kind-specific, documented per kind; never PHI beyond ids
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  acknowledged_at TIMESTAMPTZ,
  CONSTRAINT alerts_pkey PRIMARY KEY (id, created_at),      -- a partitioned table's keys must include the partition key
  CONSTRAINT alerts_kind_check CHECK (kind IN ('critical-value', 'result-ready', 'claim-submitted', 'task'))
) PARTITION BY RANGE (created_at);
CREATE INDEX alerts_unacknowledged_idx ON alerts (provider_id, created_at) WHERE acknowledged_at IS NULL;

-- HIPAA access audit: every chart READ is an event. Append-only, no FK (it must outlive and never block
-- changes to what it audits), partitioned by month.
CREATE TABLE chart_access_audit (
  id            BIGINT      GENERATED ALWAYS AS IDENTITY,
  patient_id    BIGINT      NOT NULL,
  accessed_by   BIGINT      NOT NULL,
  accessed_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  access_type   TEXT        NOT NULL,
  justification TEXT,
  CONSTRAINT chart_access_audit_pkey PRIMARY KEY (id, accessed_at),
  CONSTRAINT chart_access_audit_type_check CHECK (access_type IN ('view', 'export', 'break_glass')),
  CONSTRAINT chart_access_audit_break_glass_check CHECK (access_type <> 'break_glass' OR length(justification) >= 10)
) PARTITION BY RANGE (accessed_at);
CREATE INDEX chart_access_audit_patient_idx ON chart_access_audit (patient_id, accessed_at);

-- Note history (transaction time): every edit, amendment and co-sign, append-only
CREATE TABLE encounter_note_audit (
  id           BIGINT      GENERATED ALWAYS AS IDENTITY,
  encounter_id BIGINT      NOT NULL,
  note_version INTEGER     NOT NULL,
  change_type  TEXT        NOT NULL,
  changed_by   BIGINT      NOT NULL,
  changed_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  old_note     TEXT,
  new_note     TEXT        NOT NULL,
  CONSTRAINT encounter_note_audit_pkey PRIMARY KEY (id),
  CONSTRAINT encounter_note_audit_change_type_check CHECK (change_type IN ('edit', 'sign', 'amendment', 'cosign'))
);
CREATE INDEX encounter_note_audit_encounter_idx ON encounter_note_audit (encounter_id, changed_at);

-- Monthly partitions: a DEFAULT partition catches anything outside the created range (so an
-- insert never fails for want of a partition); the maintenance job creates months ahead (Ch 36).
CREATE FUNCTION ensure_month_partitions(parent TEXT, from_month DATE, months INTEGER) RETURNS void
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE m DATE;
BEGIN
  FOR i IN 0 .. months - 1 LOOP
    m := (date_trunc('month', from_month) + make_interval(months => i))::date;
    EXECUTE format('CREATE TABLE IF NOT EXISTS %I PARTITION OF %I FOR VALUES FROM (%L) TO (%L)',
                   parent || '_' || to_char(m, 'YYYY_MM'), parent, m, (m + interval '1 month')::date);
  END LOOP;
END $$;
CREATE TABLE alerts_default PARTITION OF alerts DEFAULT;
CREATE TABLE chart_access_audit_default PARTITION OF chart_access_audit DEFAULT;
SELECT ensure_month_partitions('alerts', DATE '2026-11-01', 3);
SELECT ensure_month_partitions('chart_access_audit', DATE '2026-11-01', 3);

-- Denormalization #1 (ACCESS_PATTERNS #3): the provider worklist, a DERIVED projection.
-- Source of truth: encounters + patients. Owner: refresh_provider_worklist(), ≤ 60 s staleness.
CREATE MATERIALIZED VIEW provider_worklist AS
SELECT e.provider_id,
       e.id               AS encounter_id,
       e.public_id        AS encounter_public_id,
       e.scheduled_for,
       e.status,
       e.reason,
       p.public_id        AS patient_public_id,
       p.full_name        AS patient_name,
       e.observation_count
  FROM encounters e
  JOIN patients p ON p.id = e.patient_id
 WHERE e.status IN ('scheduled', 'arrived', 'in-progress')
   AND p.deleted_at IS NULL;
CREATE UNIQUE INDEX provider_worklist_encounter_idx ON provider_worklist (encounter_id);   -- required by REFRESH … CONCURRENTLY
CREATE INDEX provider_worklist_provider_idx ON provider_worklist (provider_id, scheduled_for);

CREATE FUNCTION refresh_provider_worklist() RETURNS void
LANGUAGE sql SET search_path FROM CURRENT AS $$
  REFRESH MATERIALIZED VIEW CONCURRENTLY provider_worklist;   -- readers are never blocked by the refresh
$$;
