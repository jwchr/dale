import { validServiceDate } from './time.ts';

/** No live bus was saved before this day (2026-11-08 is the first in the archive). */
export const BACKFILL_FIRST_DAY = '2026-11-08';
export interface BackfillLease { mode: 'dry-run' | 'apply' | 'check'; deadline: number; firstDay?: string }
/** `<mode>:<deadline ms>` or `<mode>:<deadline ms>:<first day>`. The switch script and the Worker both read a lease with this rule. */
export function parseBackfillLease(value: unknown): BackfillLease | undefined {
  const m = typeof value === 'string' ? /^(dry-run|apply|check):([0-9]{13})(?::([0-9]{4}-[0-9]{2}-[0-9]{2}))?$/.exec(value) : null;
  if (!m || (m[3] !== undefined && (!validServiceDate(m[3].replaceAll('-', '')) || m[3] < BACKFILL_FIRST_DAY))) return undefined;
  return { mode: m[1] as BackfillLease['mode'], deadline: Number(m[2]), ...(m[3] !== undefined ? { firstDay: m[3] } : {}) };
}
