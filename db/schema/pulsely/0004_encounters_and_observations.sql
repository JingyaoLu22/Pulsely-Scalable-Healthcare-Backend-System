-- Ch 16: the clinical core. Encounters reference patients (never embedded: unbounded
-- over a care lifetime, read independently by the worklist). Diagnoses are a junction
-- (M:N to ICD-10). Observations reference their encounter; the encounter carries a
-- DENORMALIZED observation_count whose owner is a trigger (ACCESS_PATTERNS.md #4).

CREATE TABLE loinc_codes (
  code        TEXT NOT NULL,
  description TEXT NOT NULL,
  CONSTRAINT loinc_codes_pkey PRIMARY KEY (code),
  CONSTRAINT loinc_codes_code_format_check CHECK (code ~ '^[0-9]{1,7}-[0-9]$')
);

CREATE TABLE encounters (
  id                BIGINT      GENERATED ALWAYS AS IDENTITY,
  public_id         UUID        NOT NULL DEFAULT gen_random_uuid(),
  patient_id        BIGINT      NOT NULL,
  provider_id       BIGINT      NOT NULL,
  reason            TEXT        NOT NULL,
  duration_minutes  INTEGER     NOT NULL,
  scheduled_for     TIMESTAMPTZ NOT NULL,
  status            TEXT        NOT NULL DEFAULT 'scheduled',
  note              TEXT        NOT NULL DEFAULT '',
  note_version      INTEGER     NOT NULL DEFAULT 1,       -- optimistic concurrency for charting (Ch 17)
  signed_at         TIMESTAMPTZ,
  signed_by         BIGINT,
  observation_count INTEGER     NOT NULL DEFAULT 0,       -- DENORMALIZED; owner: observations_count_trg (synchronous)
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT encounters_pkey PRIMARY KEY (id),
  CONSTRAINT encounters_public_id_key UNIQUE (public_id),
  CONSTRAINT encounters_patient_id_fkey FOREIGN KEY (patient_id) REFERENCES patients (id) ON DELETE RESTRICT,
  CONSTRAINT encounters_provider_id_fkey FOREIGN KEY (provider_id) REFERENCES providers (id) ON DELETE RESTRICT,
  CONSTRAINT encounters_signed_by_fkey FOREIGN KEY (signed_by) REFERENCES providers (id) ON DELETE RESTRICT,
  CONSTRAINT encounters_reason_length_check CHECK (length(reason) BETWEEN 1 AND 500),
  CONSTRAINT encounters_duration_minutes_check CHECK (duration_minutes BETWEEN 5 AND 480),
  CONSTRAINT encounters_status_check CHECK (status IN ('scheduled', 'arrived', 'in-progress', 'signed', 'billed')),
  CONSTRAINT encounters_note_version_check CHECK (note_version >= 1),
  CONSTRAINT encounters_observation_count_check CHECK (observation_count >= 0),
  -- signed (or billed) ⇔ a signature exists: the state is the status column, the signature can't contradict it
  CONSTRAINT encounters_signature_consistency_check CHECK ((status IN ('signed', 'billed')) = (signed_at IS NOT NULL AND signed_by IS NOT NULL))
);
CREATE INDEX encounters_patient_id_idx ON encounters (patient_id);
CREATE INDEX encounters_provider_schedule_idx ON encounters (provider_id, scheduled_for);

CREATE TABLE encounter_diagnoses (
  encounter_id BIGINT      NOT NULL,
  icd10_code   TEXT        NOT NULL,
  is_primary   BOOLEAN     NOT NULL DEFAULT false,         -- the junction grew attributes: it was always an entity
  coded_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT encounter_diagnoses_pkey PRIMARY KEY (encounter_id, icd10_code),
  CONSTRAINT encounter_diagnoses_encounter_id_fkey FOREIGN KEY (encounter_id) REFERENCES encounters (id) ON DELETE CASCADE,
  CONSTRAINT encounter_diagnoses_icd10_code_fkey FOREIGN KEY (icd10_code) REFERENCES icd10_codes (code) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX encounter_diagnoses_one_primary_idx ON encounter_diagnoses (encounter_id) WHERE is_primary;  -- at most one primary
CREATE INDEX encounter_diagnoses_icd10_code_idx ON encounter_diagnoses (icd10_code);

CREATE TABLE observations (
  id           BIGINT        GENERATED ALWAYS AS IDENTITY,
  encounter_id BIGINT        NOT NULL,
  loinc_code   TEXT          NOT NULL,
  value_num    NUMERIC(12,4) NOT NULL,
  unit         TEXT          NOT NULL,
  observed_at  TIMESTAMPTZ   NOT NULL DEFAULT now(),
  CONSTRAINT observations_pkey PRIMARY KEY (id),
  CONSTRAINT observations_encounter_id_fkey FOREIGN KEY (encounter_id) REFERENCES encounters (id) ON DELETE RESTRICT, -- results outlive nothing
  CONSTRAINT observations_loinc_code_fkey FOREIGN KEY (loinc_code) REFERENCES loinc_codes (code) ON DELETE RESTRICT
);
CREATE INDEX observations_encounter_id_idx ON observations (encounter_id);

-- The copy's owner. SET search_path FROM CURRENT pins the function to THIS schema: a
-- trigger resolving `encounters` through the caller's search_path could update another
-- schema's table (and is a classic privilege-escalation vector for SECURITY DEFINER code).
CREATE FUNCTION observations_count_sync() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    UPDATE encounters SET observation_count = observation_count + 1 WHERE id = NEW.encounter_id;
  END IF;
  IF TG_OP IN ('DELETE', 'UPDATE') THEN
    UPDATE encounters SET observation_count = observation_count - 1 WHERE id = OLD.encounter_id;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER observations_count_trg
  AFTER INSERT OR DELETE OR UPDATE OF encounter_id ON observations
  FOR EACH ROW EXECUTE FUNCTION observations_count_sync();
