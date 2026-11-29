-- Ch 15 Ex 4, applied to Pulsely: where the normalization drill lands. Reference code
-- systems are small, slow-moving and keyed by the code itself (book §5: the one place a
-- natural key is the right primary key). A claim's diagnoses are ROWS, not a CSV cell.
-- ICD-10-CM codes and titles are public-domain (US NCHS/CMS). CPT descriptors are
-- AMA-licensed, so the descriptions here are Pulsely's own short paraphrases.

CREATE TABLE cpt_codes (
  code        TEXT NOT NULL,
  description TEXT NOT NULL,
  CONSTRAINT cpt_codes_pkey PRIMARY KEY (code),
  CONSTRAINT cpt_codes_code_format_check CHECK (code ~ '^[0-9]{4}[0-9A-Z]$')
);

CREATE TABLE icd10_codes (
  code        TEXT NOT NULL,
  description TEXT NOT NULL,
  CONSTRAINT icd10_codes_pkey PRIMARY KEY (code),
  CONSTRAINT icd10_codes_code_format_check CHECK (code ~ '^[A-Z][0-9][0-9A-Z](\.[0-9A-Z]{1,4})?$')
);

-- 2NF in practice: a procedure's description depends on the code alone, so it lives once, here.
ALTER TABLE claims ADD CONSTRAINT claims_cpt_code_fkey FOREIGN KEY (cpt_code) REFERENCES cpt_codes (code) ON DELETE RESTRICT;

-- 1NF: the repeating group (dx1, dx2, … or 'E11.9,I10,Z79.4') becomes child rows.
CREATE TABLE claim_diagnoses (
  claim_id   BIGINT   NOT NULL,
  icd10_code TEXT     NOT NULL,
  position   SMALLINT NOT NULL,                  -- the order the codes are reported on the claim (1 = primary)
  CONSTRAINT claim_diagnoses_pkey PRIMARY KEY (claim_id, icd10_code),
  CONSTRAINT claim_diagnoses_claim_id_position_key UNIQUE (claim_id, position),
  CONSTRAINT claim_diagnoses_position_check CHECK (position BETWEEN 1 AND 12),
  -- CASCADE: a diagnosis line cannot outlive its claim (book §5's one sanctioned cascade)
  CONSTRAINT claim_diagnoses_claim_id_fkey FOREIGN KEY (claim_id) REFERENCES claims (id) ON DELETE CASCADE,
  -- RESTRICT: a code in use is never deleted from the catalog (no deletion anomaly)
  CONSTRAINT claim_diagnoses_icd10_code_fkey FOREIGN KEY (icd10_code) REFERENCES icd10_codes (code) ON DELETE RESTRICT
);
CREATE INDEX claim_diagnoses_icd10_code_idx ON claim_diagnoses (icd10_code);
