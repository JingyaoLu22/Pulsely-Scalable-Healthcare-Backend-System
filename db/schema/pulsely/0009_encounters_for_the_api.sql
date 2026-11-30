-- Ch 19: the API's encounters move to Postgres (ADR-016/017's schedule). EXPAND only:
-- two nullable columns (metadata-only, no table rewrite) for what the API's encounter
-- carries and the Ch 16 table didn't.
--
-- The FK is added NOT VALID: no scan of existing rows under this migration's lock. It is
-- VALIDATEd in 0010, a separate step whose lock (SHARE UPDATE EXCLUSIVE) does not block writes.
-- That is the Ch 19 safe-DDL shape even though this column starts empty.

ALTER TABLE encounters
  ADD COLUMN lab_order_id TEXT,     -- the lab order the visit reviews: an id in the ORDERS SERVICE, so no FK across services
  ADD COLUMN created_by   BIGINT;   -- who scheduled it (the rendering provider is provider_id)

ALTER TABLE encounters
  ADD CONSTRAINT encounters_created_by_fkey FOREIGN KEY (created_by) REFERENCES providers (id) ON DELETE RESTRICT NOT VALID;
