import type { Dataset } from '../src/domain/types';
import { archiveUsage, debitArchiveUsage } from './archive-ledger';
import type { ArchiveReader } from './arrival-backfill';
import type { SpareWrites } from './arrival-confidence';
import { B_LIMIT } from './history-archive';
import type { HistoryStorage } from './history-journal';
import { STEP_MS, TroubleArchive } from './transit-trouble-archive';

/**
 * The schedule a saved batch names, from its verified copy in the private archive; null when there is no valid copy.
 * Throws at a limit or when the archive does not answer in time, so the caller tries again later. One load is two reads.
 */
export type ScheduleCopy = (contextKey: string, now: number, reserve: SpareWrites) => Promise<Dataset | null>;
export function scheduleCopies(storage: HistoryStorage, bucket: ArchiveReader, stopped?: (reason: 'write-budget' | 'r2-budget', at: number) => void): ScheduleCopy {
  storage.sql.exec('CREATE TABLE IF NOT EXISTS dale_archive_days (day TEXT PRIMARY KEY, class_a INTEGER NOT NULL, class_b INTEGER NOT NULL) WITHOUT ROWID');
  return async (contextKey, now, reserve) => {
    const refused = archiveUsage(storage.sql, now).b + 2 > B_LIMIT ? 'r2-budget' as const
      // Two units: the journal's reservation row and the ledger row.
      : reserve(2, now) ? undefined : 'write-budget' as const;
    if (refused) { stopped?.(refused, now); throw new Error('schedule-copy-' + refused); }
    storage.transactionSync(() => debitArchiveUsage(storage.sql, now, 0, 2));
    // Not kept after this call: a second schedule in memory is large, and it is needed about once a week.
    const page = new TroubleArchive(bucket).page(0, 0, performance.now() + STEP_MS);
    return (await page.pinnedSchedule(contextKey.slice(0, contextKey.lastIndexOf(':')), contextKey))?.ds ?? null;
  };
}
