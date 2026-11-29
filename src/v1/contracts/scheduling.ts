/**
 * Contracts for patients and appointment slots (Ch 10). Explicit DTOs: the
 * public slot representation carries no PHI (only `available`), and the booking
 * (who) is a separate, access-controlled sub-resource.
 */
import { z } from 'zod';
import type { Patient } from '../../v0/store.js';
import { PatientIdSchema } from '../domain/ids.js';
import type { Slot } from '../domain/slots.js';

export const BookSlotRequest = z.strictObject({ patientId: PatientIdSchema });

export interface SlotResponse {
  id: string;
  providerId: string;
  start: string;
  durationMinutes: number;
  available: boolean;
}
export const toSlotResponse = (s: Slot): SlotResponse => ({
  id: s.id,
  providerId: s.providerId,
  start: s.start.toISOString(),
  durationMinutes: s.durationMinutes,
  available: s.booking === null,
});

export interface BookingResponse {
  slotId: string;
  patientId: string;
  bookedAt: string;
}
export const toBookingResponse = (s: Slot & { booking: NonNullable<Slot['booking']> }): BookingResponse => ({
  slotId: s.id,
  patientId: s.booking.patientId,
  bookedAt: s.booking.bookedAt.toISOString(),
});

export interface PatientResponse {
  id: string;
  mrn: string;
  name: string;
  birthDate: string;
}
export const toPatientResponse = (p: Patient): PatientResponse => ({ id: p.id, mrn: p.mrn, name: p.name, birthDate: p.birthDate });
