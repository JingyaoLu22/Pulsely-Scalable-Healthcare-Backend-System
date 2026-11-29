-- Ch 17: the booking write and the on-call rule.
--  * appointments: the patient-facing booking record, written in the SAME transaction as
--    the slot's state change. The partial UNIQUE index is the constraint FLOOR under every
--    concurrency strategy: whatever the handler does, a slot can hold one live booking.
--  * api_id on patients and slots: the v1 contract's handle-style ids ('p-1001', 'slot-0001'),
--    so the API's scheduling port can run on this schema without a contract change.
--    (Opaque public ids for patients arrive with a v2 contract: the IDOR note in ADR-016.)
--  * providers.on_call: "at least one provider on call" (the write-skew rule).

ALTER TABLE patients ADD COLUMN api_id TEXT;
ALTER TABLE patients
  ADD CONSTRAINT patients_api_id_key UNIQUE (api_id),
  ADD CONSTRAINT patients_api_id_format_check CHECK (api_id ~ '^p-[0-9]{4}$');
ALTER TABLE appointment_slots ADD COLUMN api_id TEXT;
ALTER TABLE appointment_slots
  ADD CONSTRAINT appointment_slots_api_id_key UNIQUE (api_id),
  ADD CONSTRAINT appointment_slots_api_id_format_check CHECK (api_id ~ '^slot-[0-9]{4}$');

ALTER TABLE providers ADD COLUMN on_call BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE appointments (
  id           BIGINT      GENERATED ALWAYS AS IDENTITY,
  public_id    UUID        NOT NULL DEFAULT gen_random_uuid(),
  slot_id      BIGINT      NOT NULL,
  patient_id   BIGINT      NOT NULL,
  booked_by    BIGINT      NOT NULL,                       -- the clinician who booked it
  booked_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  status       TEXT        NOT NULL DEFAULT 'booked',
  cancelled_at TIMESTAMPTZ,
  CONSTRAINT appointments_pkey PRIMARY KEY (id),
  CONSTRAINT appointments_public_id_key UNIQUE (public_id),
  CONSTRAINT appointments_slot_id_fkey FOREIGN KEY (slot_id) REFERENCES appointment_slots (id) ON DELETE RESTRICT,
  CONSTRAINT appointments_patient_id_fkey FOREIGN KEY (patient_id) REFERENCES patients (id) ON DELETE RESTRICT,
  CONSTRAINT appointments_booked_by_fkey FOREIGN KEY (booked_by) REFERENCES providers (id) ON DELETE RESTRICT,
  CONSTRAINT appointments_status_check CHECK (status IN ('booked', 'cancelled')),
  CONSTRAINT appointments_cancel_consistency_check CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL))
);
-- THE FLOOR: one live booking per slot, enforced by the engine regardless of isolation level
CREATE UNIQUE INDEX appointments_one_live_per_slot_idx ON appointments (slot_id) WHERE status = 'booked';
CREATE INDEX appointments_patient_id_idx ON appointments (patient_id);
