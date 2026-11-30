/**
 * The HAND-WIRED composition root (Ch 13's style, kept for the node:http and
 * Express transports): every application service, built by hand, in dependency
 * order. This is the "forty-line composition root" the book's §1 warns about;
 * src/nest/ hands the same graph to a DI container instead. Both build the SAME
 * classes, so every transport runs the same use cases.
 */
import type { Store } from '../v0/store.js';
import type { Clearinghouse } from '../v1/clearinghouse.js';
import type { ClinicalStore } from '../v1/clinical-store.js';
import { AlertsService } from './alerts/alerts.service.js';
import { ClaimService } from './claims/application/claim.service.js';
import { AlertsNotifierAdapter, EncountersLedgerAdapter, InMemoryClaimRepository, StubClearinghouseAdapter } from './claims/infra/adapters.js';
import { EncountersService } from './encounters/encounters.service.js';
import { OrdersService } from './orders/orders.service.js';
import { PatientsService } from './patients/patients.service.js';
import { SchedulingService } from './scheduling/scheduling.service.js';
import { InMemorySlotStore, type SlotStore } from './scheduling/slot-store.js';
import { InMemoryEncounterStore, type EncounterStore } from './encounters/encounter-store.js';
import { InMemoryPatientDirectory, type PatientDirectory } from './patients/patient-directory.js';
import { SearchService } from './search/search.service.js';
import { systemClock, type Clock } from './shared/clock.js';

export interface AppServices {
  patients: PatientsService;
  search: SearchService;
  encounters: EncountersService;
  scheduling: SchedulingService;
  orders: OrdersService;
  alerts: AlertsService;
  claims: ClaimService;
}

export function composeServices(d: {
  store: Store;
  clinical: ClinicalStore;
  clearinghouse: Clearinghouse;
  clock?: Clock;
  log?: (line: string) => void;
  slots?: SlotStore;
  /** Ch 19: the encounter and patient ports; absent, the in-memory adapters over `clinical` and `store` */
  encounterStore?: EncounterStore;
  patientDirectory?: PatientDirectory;
}): AppServices {
  const clock = d.clock ?? systemClock;
  const patients = new PatientsService(d.patientDirectory ?? new InMemoryPatientDirectory(d.store));
  const encounters = new EncountersService(d.encounterStore ?? new InMemoryEncounterStore(d.clinical), patients, clock);
  const alerts = new AlertsService();
  const claims = new ClaimService(
    new InMemoryClaimRepository(d.clinical),
    new StubClearinghouseAdapter(d.clearinghouse),
    new EncountersLedgerAdapter(encounters),
    new AlertsNotifierAdapter(alerts, () => clock.now()),
    clock,
    d.log,
  );
  return { patients, search: new SearchService(patients), encounters, scheduling: new SchedulingService(d.slots ?? new InMemorySlotStore(d.clinical), patients, clock), orders: new OrdersService(d.clinical), alerts, claims };
}
