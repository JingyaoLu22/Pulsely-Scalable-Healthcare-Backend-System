-- Pulsely's first relational schema (Ch 15, book §4): every constraint below is an
-- invariant the ENGINE enforces against every writer (the API, workers, migrations,
-- a 3 a.m. psql session), not a validation the application hopes it remembered.
--
-- Unqualified names: the migration runner (src/db/migrate.ts) sets search_path to
-- the target schema (`pulsely`, or a throwaway schema in tests). All data synthetic.

CREATE TABLE patients (
  id            BIGINT      GENERATED ALWAYS AS IDENTITY,   -- surrogate key: stable, never reused, meaningless
  mrn           TEXT        NOT NULL,                        -- natural candidate key (may be corrected/merged: NOT the PK)
  full_name     TEXT        NOT NULL,
  date_of_birth DATE        NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT patients_pkey    PRIMARY KEY (id),              -- PK ⇒ NOT NULL + UNIQUE
  CONSTRAINT patients_mrn_key UNIQUE (mrn),                  -- the split-chart race, made structurally impossible
  CONSTRAINT patients_mrn_format_check CHECK (mrn ~ '^MRN-[0-9]{6}$')
);

CREATE TABLE claims (
  id                  BIGINT      GENERATED ALWAYS AS IDENTITY,
  patient_id          BIGINT      NOT NULL,
  cpt_code            TEXT        NOT NULL,                  -- the procedure billed (CPT code system)
  charge_amount_cents INTEGER     NOT NULL,                  -- money in integer minor units, never a float
  status              TEXT        NOT NULL DEFAULT 'draft',
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT claims_pkey PRIMARY KEY (id),
  CONSTRAINT claims_patient_id_fkey FOREIGN KEY (patient_id) REFERENCES patients (id) ON DELETE RESTRICT, -- no orphaned bill
  CONSTRAINT claims_charge_amount_cents_check CHECK (charge_amount_cents >= 0),
  CONSTRAINT claims_status_check CHECK (status IN ('draft', 'submitted', 'paid', 'denied'))              -- an enum, enforced
);
-- An FK is not an index in Postgres: "this patient's claims" would scan the table without one (Ch 18/19 explain why).
CREATE INDEX claims_patient_id_idx ON claims (patient_id);

-- Book §1: two front-desk staff must never create the same 9:00 slot for the same provider.
CREATE TABLE appointment_slots (
  id               BIGINT      GENERATED ALWAYS AS IDENTITY,
  provider_id      TEXT        NOT NULL,
  starts_at        TIMESTAMPTZ NOT NULL,
  duration_minutes INTEGER     NOT NULL,
  CONSTRAINT appointment_slots_pkey PRIMARY KEY (id),
  CONSTRAINT appointment_slots_provider_id_starts_at_key UNIQUE (provider_id, starts_at),
  CONSTRAINT appointment_slots_duration_minutes_check CHECK (duration_minutes BETWEEN 5 AND 480)
);
