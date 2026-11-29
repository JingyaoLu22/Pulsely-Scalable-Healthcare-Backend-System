/**
 * The clearinghouse, STUBBED (Ch 10). In the book's §1 incident the money bug is
 * that a retried POST /claims submits to the clearinghouse twice. This stub
 * counts submissions so a test can assert "exactly one", and it takes real time
 * (an await), so a retry can arrive while the first submission is in flight.
 * A real 837 integration, and the outbox that replaces this dual write, are Part V.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import type { ClaimId } from './domain/ids.js';

export interface Submission {
  claimId: ClaimId;
  ref: string;
}

export interface Clearinghouse {
  submit(claimId: ClaimId): Promise<{ ref: string }>;
  submissions(): readonly Submission[];
}

export function createClearinghouse(latencyMs = 50): Clearinghouse {
  const sent: Submission[] = [];
  return {
    async submit(claimId) {
      await sleep(latencyMs); // the network round trip to the payer's clearinghouse
      const ref = `CH-${String(sent.length + 1).padStart(6, '0')}`;
      sent.push({ claimId, ref });
      return { ref };
    },
    submissions: () => sent,
  };
}
