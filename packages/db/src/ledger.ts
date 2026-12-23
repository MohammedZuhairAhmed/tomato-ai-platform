import { and, asc, eq, gte, lt } from 'drizzle-orm';
import type { Db } from './client.ts';
import { ledgerEntries } from './schema.ts';

const DAY = 86_400_000;

/** What one request cost. `around` keeps the search inside three days, which the index on `ts` makes quick. */
export function ledgerOfTrace(db: Db, traceId: string, around: Date) {
  return db
    .select({
      event_id: ledgerEntries.eventId, team_id: ledgerEntries.teamId, amount_mc: ledgerEntries.amountMc, tokens: ledgerEntries.tokens, provider: ledgerEntries.provider,
      model: ledgerEntries.model, pricing_version: ledgerEntries.pricingVersion, recorded_at: ledgerEntries.recordedAt,
    })
    .from(ledgerEntries)
    .where(and(eq(ledgerEntries.traceId, traceId), gte(ledgerEntries.ts, new Date(around.getTime() - DAY)), lt(ledgerEntries.ts, new Date(around.getTime() + 2 * DAY))))
    .orderBy(asc(ledgerEntries.recordedAt), asc(ledgerEntries.line));
}
export type LedgerLine = Awaited<ReturnType<typeof ledgerOfTrace>>[number];
