/**
 * The vitals parse gate (Ch 9 pays the debt Ch 2 recorded in app.ts: v0 stored
 * `{"value":"72"}` as-is). A DISCRIMINATED UNION on `type`: each vital type fixes
 * its unit and a physiologically plausible range, so `{"type":"spo2","value":720}`
 * or `{"type":"heart_rate","unit":"%"}` fail at the door, not on a chart.
 *
 * Values are JSON numbers only, never coerced: a device that sends "72" is
 * broken, and guessing what it meant is not the server's job on clinical data.
 * The object is strict: `id`, `recordedAt`, `patientId` are server-owned, and a
 * client that sends them is told so (400) instead of being silently ignored.
 */
import { z } from 'zod';

const reading = <T extends string, U extends string>(type: T, unit: U, min: number, max: number, integer: boolean) =>
  z.strictObject({
    type: z.literal(type),
    value: integer ? z.number().int().min(min).max(max) : z.number().min(min).max(max),
    unit: z.literal(unit),
  });

export const VitalReading = z.discriminatedUnion('type', [
  reading('heart_rate', 'bpm', 20, 300, true),
  reading('respiratory_rate', '/min', 4, 80, true),
  reading('spo2', '%', 50, 100, false),
  reading('systolic_bp', 'mmHg', 50, 300, true),
  reading('diastolic_bp', 'mmHg', 20, 200, true),
  reading('body_temperature', 'Cel', 30, 45, false),
  reading('weight', 'kg', 0.3, 500, false),
]);
export type VitalReading = z.output<typeof VitalReading>;
export type VitalType = VitalReading['type'];
