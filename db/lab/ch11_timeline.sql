-- Ch 11 LAB (Postgres borrowed on credit, like Ch 8): a chart timeline big enough
-- to make offset's cost visible. Lives in the `lab` schema; Ch 15 starts clean.
-- All data is SYNTHETIC.
--
-- 1,000,000 timeline entries: one long-history patient (p-long) with 300,000 of
-- them (the book's "reporting integration syncing a long-history patient's chart"),
-- the rest spread over 7,000 other patients.
CREATE SCHEMA IF NOT EXISTS lab;
DROP TABLE IF EXISTS lab.chart_timeline;
CREATE TABLE lab.chart_timeline (
  id          bigint      PRIMARY KEY,
  patient_id  text        NOT NULL,
  created_at  timestamptz NOT NULL,
  kind        text        NOT NULL,
  summary     text        NOT NULL
);

INSERT INTO lab.chart_timeline (id, patient_id, created_at, kind, summary)
SELECT g,
       CASE WHEN g % 10 < 3 THEN 'p-long' ELSE 'p-' || lpad(((g::bigint * 7919) % 7000)::text, 5, '0') END,
       -- one entry every ~30 s going back ~1 year; every 50th entry shares the
       -- timestamp of entry g-10 (the same patient: an order set / a vitals panel),
       -- so p-long has 20,000 same-instant ties: the keyset tiebreaker is exercised
       timestamptz '2026-11-29 12:00:00+00' - make_interval(secs => (g - (CASE WHEN g % 50 = 0 THEN 10 ELSE 0 END)) * 30),
       (ARRAY['note','vital','result','order','message'])[1 + g % 5],
       'synthetic timeline entry ' || g
FROM generate_series(1, 1000000) AS g;

-- The index the keyset SEEK needs: same columns, same directions as the ORDER BY.
CREATE INDEX chart_timeline_patient_created_id ON lab.chart_timeline (patient_id, created_at DESC, id DESC);
ANALYZE lab.chart_timeline;
