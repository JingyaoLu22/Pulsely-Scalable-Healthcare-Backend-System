-- Ch 8 LAB schema (borrowed on credit): just enough for the streaming export.
-- Lives in its own `lab` schema so Ch 15's real data model starts clean.
-- All data is SYNTHETIC.
CREATE SCHEMA IF NOT EXISTS lab;

CREATE TABLE IF NOT EXISTS lab.encounters (
  id             bigint PRIMARY KEY,
  provider_id    text   NOT NULL,
  patient_id     text   NOT NULL,
  encounter_date date   NOT NULL,
  status         text   NOT NULL,
  note           text   NOT NULL
);
-- the export reads one provider's encounters in id order
CREATE INDEX IF NOT EXISTS encounters_provider_id_idx ON lab.encounters (provider_id, id);

-- Append-only record of bulk PHI reads (Ch 8 Ex 1). The real audit stream is Ch 34.
CREATE TABLE IF NOT EXISTS lab.audit_events (
  id          bigserial   PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  request_id  text        NOT NULL,
  actor_id    text        NOT NULL,
  action      text        NOT NULL,
  detail      jsonb       NOT NULL
);
