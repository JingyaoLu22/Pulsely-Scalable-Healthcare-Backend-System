/** SearchService (plain-layered): the expensive read (cost 5, ADR-011). A scan over the panel today, an index in Ch 22. */
import type { Patient } from '../../v0/store.js';
import type { Actor } from '../../v1/domain/actors.js';
import type { SortSpec } from '../../v1/pagination.js';
import { fold, type PatientsService } from '../patients/patients.service.js';

export const BY_NAME: SortSpec<Patient> = { dir: 'asc', key: (p) => [fold(p.name), p.id] };

export class SearchService {
  constructor(private readonly patients: PatientsService) {}

  /** Name (folded, substring) or exact MRN, within the care team. Returns the folded needle (the cursor scope). */
  async patientsMatching(actor: Actor, q: string): Promise<{ needle: string; hits: Patient[] }> {
    const needle = fold(q);
    return { needle, hits: (await this.patients.visible(actor)).filter((p) => fold(p.name).includes(needle) || p.mrn === q.toUpperCase()) };
  }
}
