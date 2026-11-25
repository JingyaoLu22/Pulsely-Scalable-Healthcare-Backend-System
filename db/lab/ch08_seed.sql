-- ~5 M synthetic encounters for Dr. Reyes (c-reyes) and 20 k for Dr. Okafor (c-okafor).
TRUNCATE lab.encounters;
INSERT INTO lab.encounters (id, provider_id, patient_id, encounter_date, status, note)
SELECT g,
       CASE WHEN g <= 5000000 THEN 'c-reyes' ELSE 'c-okafor' END,
       'p-' || lpad((1000 + g % 900)::text, 4, '0'),
       date '2024-01-01' + (g % 700),
       (ARRAY['scheduled','arrived','in-progress','signed','billed'])[1 + g % 5],
       'Synthetic follow-up note #' || g || ': vitals reviewed, plan unchanged. Not real clinical data.'
FROM generate_series(1, 5020000) AS g;
ANALYZE lab.encounters;
