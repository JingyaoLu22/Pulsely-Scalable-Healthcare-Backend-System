-- Ch 16: billing modeled for its whole lifecycle.
--  * claim_line_items: the WEAK entity (identity borrowed from the claim) carrying a
--    SNAPSHOT of what was billed: CPT, description and charge as of the service date.
--    The live catalog can change or retire a service without touching a submitted claim.
--  * billable_services + service_charge_history: the fee schedule over VALID time
--    ("what did 99213 cost on the service date?"), plus the transaction time it was recorded.
--  * claims: EXPAND phase towards the API's claim (public id, encounter link, the
--    accepted state, clearinghouse ref, a submission idempotency key). The Ch 15 single-line
--    columns (cpt_code, charge_amount_cents) stay, in sync with line 1, until CONTRACT.

-- the no-overlap constraint below needs equality on BIGINT inside a GiST index
CREATE EXTENSION IF NOT EXISTS btree_gist SCHEMA public;

CREATE TABLE billable_services (
  id          BIGINT      GENERATED ALWAYS AS IDENTITY,
  cpt_code    TEXT        NOT NULL,
  description TEXT        NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  retired_at  TIMESTAMPTZ,                                  -- live configuration until retired; never hard-deleted
  CONSTRAINT billable_services_pkey PRIMARY KEY (id),
  CONSTRAINT billable_services_cpt_code_fkey FOREIGN KEY (cpt_code) REFERENCES cpt_codes (code) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX billable_services_one_live_per_cpt_idx ON billable_services (cpt_code) WHERE retired_at IS NULL;

CREATE TABLE service_charge_history (
  service_id   BIGINT      NOT NULL,
  charge_cents BIGINT      NOT NULL,
  valid_from   TIMESTAMPTZ NOT NULL,                        -- VALID time: when the price was true in the world
  valid_to     TIMESTAMPTZ,                                 -- NULL = in effect now
  recorded_at  TIMESTAMPTZ NOT NULL DEFAULT now(),          -- TRANSACTION time: when the database learned it
  CONSTRAINT service_charge_history_pkey PRIMARY KEY (service_id, valid_from),
  CONSTRAINT service_charge_history_service_id_fkey FOREIGN KEY (service_id) REFERENCES billable_services (id) ON DELETE RESTRICT,
  CONSTRAINT service_charge_history_charge_cents_check CHECK (charge_cents >= 0),
  CONSTRAINT service_charge_history_range_check CHECK (valid_to IS NULL OR valid_to > valid_from),
  -- one price at any instant: no two periods of the same service may overlap
  CONSTRAINT service_charge_history_no_overlap EXCLUDE USING gist (service_id WITH =, tstzrange(valid_from, valid_to, '[)') WITH &&)
);

-- claims: EXPAND (additive; existing rows and Ch 15-style writers keep working)
ALTER TABLE claims
  ADD COLUMN public_id         UUID NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN encounter_id      BIGINT,                      -- partial participation: Ch 15 claims predate encounters
  ADD COLUMN clearinghouse_ref TEXT,
  ADD COLUMN submission_key    TEXT,                        -- exactly-once submission (ACCESS_PATTERNS #11; Ch 17/25/26)
  ADD COLUMN paid_amount_cents BIGINT,
  ADD COLUMN submitted_at      TIMESTAMPTZ,
  ALTER COLUMN cpt_code DROP NOT NULL,                      -- a multi-line claim has no single CPT: the lines do
  ALTER COLUMN charge_amount_cents DROP NOT NULL;
ALTER TABLE claims
  ADD CONSTRAINT claims_public_id_key UNIQUE (public_id),
  ADD CONSTRAINT claims_encounter_id_fkey FOREIGN KEY (encounter_id) REFERENCES encounters (id) ON DELETE RESTRICT,
  ADD CONSTRAINT claims_submission_key_key UNIQUE (submission_key),
  DROP CONSTRAINT claims_status_check,
  ADD CONSTRAINT claims_status_check CHECK (status IN ('draft', 'submitted', 'accepted', 'paid', 'denied')),
  ADD CONSTRAINT claims_paid_amount_cents_check CHECK (paid_amount_cents IS NULL OR (paid_amount_cents >= 0 AND status = 'paid')),
  -- legacy single-line shape: both or neither (a new-style claim carries its facts in line items)
  ADD CONSTRAINT claims_legacy_line_pair_check CHECK ((cpt_code IS NULL) = (charge_amount_cents IS NULL));
-- CONTRACT (later, gated on readers of claims.cpt_code): drop the legacy pair, and tighten
-- to (status = 'paid') = (paid_amount_cents IS NOT NULL) once every writer records the payment.
CREATE INDEX claims_encounter_id_idx ON claims (encounter_id);

CREATE TABLE claim_line_items (
  claim_id                     BIGINT  NOT NULL,
  line_no                      INTEGER NOT NULL,
  service_id                   BIGINT,                      -- provenance only; may be retired or gone
  cpt_code_snapshot            TEXT    NOT NULL,            -- frozen at the service date
  description_snapshot         TEXT    NOT NULL,            -- frozen at the service date
  charge_amount_cents_snapshot BIGINT  NOT NULL,            -- frozen at the service date
  units                        INTEGER NOT NULL DEFAULT 1,
  CONSTRAINT claim_line_items_pkey PRIMARY KEY (claim_id, line_no),      -- weak entity: a partial key inside the owner
  CONSTRAINT claim_line_items_claim_id_fkey FOREIGN KEY (claim_id) REFERENCES claims (id) ON DELETE RESTRICT,
  CONSTRAINT claim_line_items_service_id_fkey FOREIGN KEY (service_id) REFERENCES billable_services (id) ON DELETE SET NULL,
  CONSTRAINT claim_line_items_line_no_check CHECK (line_no BETWEEN 1 AND 50),
  CONSTRAINT claim_line_items_units_check CHECK (units BETWEEN 1 AND 999),
  CONSTRAINT claim_line_items_charge_check CHECK (charge_amount_cents_snapshot >= 0)
  -- deliberately NO foreign key on cpt_code_snapshot: a snapshot must survive even a code's withdrawal
);

-- BACKFILL: every existing (Ch 15-shaped) claim gets its line 1
INSERT INTO claim_line_items (claim_id, line_no, cpt_code_snapshot, description_snapshot, charge_amount_cents_snapshot)
SELECT c.id, 1, c.cpt_code, k.description, c.charge_amount_cents
  FROM claims c JOIN cpt_codes k ON k.code = c.cpt_code
 WHERE c.cpt_code IS NOT NULL;

-- SYNC during the expand phase: a legacy single-line write keeps line 1 in step
CREATE FUNCTION claims_legacy_line_sync() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  IF NEW.cpt_code IS NULL THEN RETURN NULL; END IF;
  INSERT INTO claim_line_items (claim_id, line_no, cpt_code_snapshot, description_snapshot, charge_amount_cents_snapshot)
  SELECT NEW.id, 1, NEW.cpt_code, k.description, NEW.charge_amount_cents FROM cpt_codes k WHERE k.code = NEW.cpt_code
  ON CONFLICT (claim_id, line_no) DO UPDATE
    SET cpt_code_snapshot = EXCLUDED.cpt_code_snapshot,
        description_snapshot = EXCLUDED.description_snapshot,
        charge_amount_cents_snapshot = EXCLUDED.charge_amount_cents_snapshot;
  RETURN NULL;
END $$;
CREATE TRIGGER claims_legacy_line_sync_trg
  AFTER INSERT OR UPDATE OF cpt_code, charge_amount_cents ON claims
  FOR EACH ROW EXECUTE FUNCTION claims_legacy_line_sync();
