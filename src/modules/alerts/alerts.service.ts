/**
 * AlertsService (plain-layered): Pulsely's in-process alert inbox. Today it hears
 * one thing, "a claim was submitted" (the billing worklist's feed, through the
 * Claims module's Notifier port); realtime delivery to clinicians is Ch 28.
 * Bounded: the newest 1,000 alerts are kept, older ones are counted and dropped.
 */
import type { ClaimId, PatientId } from '../../v1/domain/ids.js';

export interface Alert {
  kind: 'claim-submitted';
  claimId: ClaimId;
  patientId: PatientId;
  at: Date;
}

export class AlertsService {
  private readonly inbox: Alert[] = [];
  private dropped = 0;
  constructor(private readonly capacity = 1000) {}

  raise(alert: Alert): void {
    this.inbox.push(alert);
    if (this.inbox.length > this.capacity) {
      this.inbox.shift();
      this.dropped++;
    }
  }
  recent(n = 20): readonly Alert[] {
    return this.inbox.slice(-n);
  }
  stats(): { held: number; dropped: number } {
    return { held: this.inbox.length, dropped: this.dropped };
  }
}
