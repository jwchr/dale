import type { Drive } from './roads';

// Dale's own allowances, not measured. Every screen that uses them shows the minutes.
export const PARK_AND_WALK_MS = 3 * 60_000;
export const SAFE_MARGIN_MS = 3 * 60_000;

export interface CatchStop {
  readonly index: number;
  readonly stopId: string;
  /** The caller passes a live time only while it is fresh and not yet past; otherwise the timetable or nothing. */
  readonly bus?: { readonly at: number; readonly source: 'live' | 'schedule' };
}

type Verdict = 'catch' | 'tight' | 'maybe' | 'late' | 'unknown';
type CatchRow = CatchStop & {
  readonly verdict: Verdict;
  readonly readyAt?: number;
  readonly marginMs?: number;
};
type CatchResult =
  | { readonly state: 'no_position'; readonly reason: 'invalid' | 'stale' | 'future' | 'inaccurate' }
  | { readonly state: 'ready'; readonly rows: readonly CatchRow[]; readonly best?: CatchRow; readonly last?: CatchRow };

export function catchStops({ now, fix, stops, drives }: {
  readonly now: number;
  readonly fix: { readonly at: number; readonly accuracyM: number };
  readonly stops: { readonly rows: readonly CatchStop[]; readonly complete: boolean };
  readonly drives: readonly (Drive | undefined)[];
}): CatchResult {
  if (!Number.isFinite(now) || !Number.isFinite(fix.at) || !Number.isFinite(fix.accuracyM) || fix.accuracyM < 0) {
    return { state: 'no_position', reason: 'invalid' };
  }
  if (now - fix.at > 30_000) return { state: 'no_position', reason: 'stale' };
  if (fix.at - now > 5_000) return { state: 'no_position', reason: 'future' };
  if (fix.accuracyM > 100) return { state: 'no_position', reason: 'inaccurate' };

  const rows: CatchRow[] = stops.rows.map(stop => {
    const drive = drives[stop.index];
    const readyAt = drive && Number.isFinite(drive.seconds) && drive.seconds >= 0
      ? now + drive.seconds * 1000 + PARK_AND_WALK_MS : undefined;
    if (readyAt === undefined || !Number.isFinite(readyAt)) return { ...stop, verdict: 'unknown' };
    const marginMs = stop.bus && stop.bus.at - readyAt;
    if (marginMs === undefined || !Number.isFinite(marginMs)) return { ...stop, readyAt, verdict: 'unknown' };
    const verdict = marginMs < 0 ? 'late' : stop.bus?.source === 'schedule' ? 'maybe'
      : marginMs >= SAFE_MARGIN_MS ? 'catch' : 'tight';
    return { ...stop, readyAt, marginMs, verdict };
  });
  const best = rows.find(row => row.verdict === 'catch') ?? rows.find(row => row.verdict === 'tight')
    ?? rows.find(row => row.verdict === 'maybe');
  let last: CatchRow | undefined;
  if (stops.complete) {
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]!;
      if (row.verdict === 'unknown') break;
      if (row.verdict === 'catch') {
        last = row;
        break;
      }
    }
  }
  return { state: 'ready', rows, best, last };
}
