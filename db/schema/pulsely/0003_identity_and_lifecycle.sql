-- Ch 16: providers, and the patient lifecycle (docs/architecture/data-model.md).
-- EXPAND-only on `patients`: every change is additive, existing rows get values, no
-- existing writer breaks. (On a 50M-row table, ADD COLUMN … DEFAULT gen_random_uuid()
-- rewrites the table under an ACCESS EXCLUSIVE lock: the production form is
-- add-nullable → backfill in batches → SET DEFAULT/NOT NULL. Ch 19 measures it.)

CREATE TABLE providers (
  id         BIGINT      GENERATED ALWAYS AS IDENTITY,
  handle     TEXT        NOT NULL,                       -- the API's internal provider id ('c-reyes')
  npi        TEXT        NOT NULL,                       -- National Provider Identifier (synthetic values only)
  full_name  TEXT        NOT NULL,
  status     TEXT        NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT providers_pkey PRIMARY KEY (id),
  CONSTRAINT providers_handle_key UNIQUE (handle),
  CONSTRAINT providers_npi_key UNIQUE (npi),
  CONSTRAINT providers_npi_format_check CHECK (npi ~ '^[0-9]{10}$'),
  CONSTRAINT providers_status_check CHECK (status IN ('active', 'inactive'))  -- deactivated, never deleted (history points here)
);

ALTER TABLE patients
  ADD COLUMN public_id      UUID        NOT NULL DEFAULT gen_random_uuid(), -- the ONLY id that leaves the database (§8: no sequential PKs in URLs)
  ADD COLUMN status         TEXT        NOT NULL DEFAULT 'active',
  ADD COLUMN merged_into_id BIGINT,
  ADD COLUMN updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN deleted_at     TIMESTAMPTZ;                                    -- soft delete: NULL = live

ALTER TABLE patients
  ADD CONSTRAINT patients_public_id_key UNIQUE (public_id),
  ADD CONSTRAINT patients_status_check CHECK (status IN ('active', 'inactive', 'merged', 'deceased')),
  ADD CONSTRAINT patients_merged_into_fkey FOREIGN KEY (merged_into_id) REFERENCES patients (id) ON DELETE RESTRICT,
  -- not a nullable-as-state-machine: `status` is the truth, and the pointer exists exactly when it says 'merged'
  ADD CONSTRAINT patients_merge_consistency_check CHECK ((status = 'merged') = (merged_into_id IS NOT NULL)),
  -- (NULL <> id is UNKNOWN, and a CHECK passes on UNKNOWN: only a real self-pointer is refused)
  ADD CONSTRAINT patients_not_merged_into_self_check CHECK (merged_into_id <> id);

-- live-row lookups by name stay cheap and never see soft-deleted charts
CREATE INDEX patients_live_name_idx ON patients (full_name) WHERE deleted_at IS NULL;
