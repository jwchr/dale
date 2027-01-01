import { NJT_HORIZONS, type EstimateAbstention } from './etaBacktest';

/** How far off NJ Transit's estimates were, for one route and one lead time, as counts that add up over days
 *  (docs/plans/2026-12-26-estimate-score.md, rule 4). Lists are short: a missing row at the end is zero. */
export interface EstimateCounts {
  /** Buses that came later than it said, zero included: one row per half minute, the last for 30 minutes and more. */
  late: number[];
  /** Buses that came earlier: one row per half minute, the last for 10 minutes and more. */
  early: number[];
  /** An error of 3 minutes or less either way, both ends in. The rows alone would put exactly 3 minutes outside. */
  within3: number;
  /** Arrivals with no estimate to check, in the order passed-first, skipped-over, none. */
  unchecked: [number, number, number];
}
export interface EstimateDayCounts {
  /** Trips left out because a second bus passed several of their stops, out of all trips with an arrival. */
  trips: number; ofTrips: number;
  /** By route, one entry per lead time in the order of NJT_HORIZONS. */
  routes: Record<string, EstimateCounts[]>;
}

const HALF_MINUTE = 30_000, LATE_END = 60, EARLY_END = 20;
const UNCHECKED: readonly EstimateAbstention[] = ['passed-first', 'skipped-over', 'none'];
export const emptyEstimateCounts = (): EstimateCounts => ({ late: [], early: [], within3: 0, unchecked: [0, 0, 0] });
export const emptyLeads = (): EstimateCounts[] => NJT_HORIZONS.map(emptyEstimateCounts);

const bump = (rows: number[], row: number, by = 1) => {
  while (rows.length <= row) rows.push(0);
  rows[row]! += by;
};

/** `error` is the arrival minus NJ Transit's estimate in ms, so plus means the bus came later than it said. */
export function addEstimate(counts: EstimateCounts, error: number | EstimateAbstention) {
  if (typeof error === 'string') { counts.unchecked[UNCHECKED.indexOf(error)]!++; return; }
  if (error >= 0) bump(counts.late, Math.min(LATE_END, Math.floor(error / HALF_MINUTE)));
  else bump(counts.early, Math.min(EARLY_END, Math.floor(-error / HALF_MINUTE)));
  if (Math.abs(error) <= 180_000) counts.within3++;
}

export function sumEstimateCounts(list: readonly EstimateCounts[]): EstimateCounts {
  const sum = emptyEstimateCounts();
  for (const { late, early, within3, unchecked } of list) {
    late.forEach((n, row) => bump(sum.late, row, n));
    early.forEach((n, row) => bump(sum.early, row, n));
    sum.within3 += within3;
    unchecked.forEach((n, i) => { sum.unchecked[i]! += n; });
  }
  return sum;
}

export const checkedEstimates = ({ late, early }: EstimateCounts) => [...late, ...early].reduce((sum, n) => sum + n, 0);

/** The middle arrival's error in whole minutes, plus for later than NJ Transit said; 0 is under a minute either way.
 *  With an even number it is the earlier of the two in the middle. 30 and -10 also stand for everything beyond them. */
export function usualEstimateMinutes(counts: EstimateCounts): number | undefined {
  const checked = checkedEstimates(counts);
  if (!checked) return;
  let left = Math.ceil(checked / 2);
  // Row 0 and 1 are under a minute; 2 is a minute to a minute and a half, 3 and 4 round to 2 minutes, and so on.
  const minutes = (row: number) => row < 2 ? 0 : Math.floor((row + 1) / 2);
  for (let row = counts.early.length - 1; row >= 0; row--) if ((left -= counts.early[row]!) <= 0) return -minutes(row) || 0;
  for (let row = 0; row < counts.late.length; row++) if ((left -= counts.late[row]!) <= 0) return minutes(row);
}
