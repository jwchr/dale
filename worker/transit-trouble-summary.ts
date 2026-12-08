import { validServiceDate } from '../src/domain/liveBus';
import { addDays } from '../src/domain/time';
import { DAY_TYPES, groupKey, integer, isTroubleRoute, isoDate, object, TROUBLE_ROUTES, type DayReport } from './transit-trouble-reducer';

export const TROUBLE_PATH = '/v1/transit-trouble';
// 2: route 166 joined (Dec 2026); running totals restart so 166 is not mixed into method-1 history.
export const METHOD_VERSION = 2;
export const DAY_ROW_LIMIT = 16_384;
export const SUMMARY_LIMIT = 128_000;
export const SOURCE = {
  en: "From NJ Transit's own GPS, collected by Dale. Historical information, not real time.",
  es: 'Del GPS de NJ Transit, recopilado por Dale. Información histórica, no en tiempo real.',
} as const;
const unavailable = { status: 'unavailable' } as const;
const countFields = ['daysWithBusCounts', 'measuredBusDays', 'unknownLatenessBusDays', 'stopSamples',
  'includedDays', 'partialDays', 'missingDays'] as const;
const groupFields = ['measuredBuses', 'late5', 'late10'] as const;
type GroupTotals = Pick<DayReport['rush'][number], 'route' | 'direction' | 'dayType'> & {
  rush: Record<typeof groupFields[number], number>; normal: Record<typeof groupFields[number], number>;
};
type MissingRange = { first: string; last: string };
type Totals = Record<typeof countFields[number], number> & {
  busDays: number | null; late5BusDays: number | null; late10BusDays: number | null;
  firstDate: string; lastCompletedDate: string; peak: number | null; worstDelayMs: number | null; lowerBound: boolean;
  missingRanges: MissingRange[]; rush: GroupTotals[];
};
export interface TroubleSummary {
  methodVersion: typeof METHOD_VERSION;
  computedAt: number;
  source: typeof SOURCE;
  latestDay: DayReport;
  running: Totals;
  weather: typeof unavailable;
  miles: typeof unavailable;
}
const shift = (date: string, n: number) => isoDate(addDays(date.replaceAll('-', ''), n));

function adjustRanges(ranges: MissingRange[], date: string, missing: boolean) {
  const i = ranges.findIndex((range) => range.last >= date);
  const range = ranges[i];
  if (range && range.first <= date) {
    if (!missing) ranges.splice(i, 1, ...(range.first < date ? [{ first: range.first, last: shift(date, -1) }] : []),
      ...(range.last > date ? [{ first: shift(date, 1), last: range.last }] : []));
  } else if (missing) {
    const at = i === -1 ? ranges.length : i;
    const prev = ranges[at - 1], joinsPrev = !!prev && shift(prev.last, 1) === date;
    const joinsNext = !!range && shift(date, 1) === range.first;
    ranges.splice(at - Number(joinsPrev), Number(joinsPrev) + Number(joinsNext),
      { first: joinsPrev ? prev.first : date, last: joinsNext ? range.last : date });
  }
}
function changeTotals(totals: Totals, report: DayReport, sign: 1 | -1) {
  totals.busDays = (totals.busDays ?? 0) + sign * (report.busesSeen ?? 0);
  totals.daysWithBusCounts += sign * Number(report.busesSeen !== null);
  totals.measuredBusDays += sign * report.measuredBuses;
  totals.unknownLatenessBusDays += sign * report.unknownLatenessBuses;
  totals.stopSamples += sign * report.stopSamples;
  totals.late5BusDays = (totals.late5BusDays ?? 0) + sign * (report.late5 ?? 0);
  totals.late10BusDays = (totals.late10BusDays ?? 0) + sign * (report.late10 ?? 0);
  totals.includedDays += sign * Number(report.coverage.status !== 'missing');
  totals.partialDays += sign * Number(report.coverage.status === 'partial');
  totals.missingDays += sign * Number(report.coverage.status === 'missing');
  for (const group of report.rush) {
    if (group.comparison !== 'ready') continue;
    let total = totals.rush.find((g) => groupKey(g) === groupKey(group));
    if (!total) {
      total = { route: group.route, direction: group.direction, dayType: group.dayType,
        rush: { measuredBuses: 0, late5: 0, late10: 0 }, normal: { measuredBuses: 0, late5: 0, late10: 0 } };
      totals.rush.push(total);
    }
    for (const window of ['rush', 'normal'] as const)
      for (const field of groupFields) total[window][field] += sign * group[window][field];
  }
  totals.rush = totals.rush.filter((g) => g.rush.measuredBuses > 0 && g.normal.measuredBuses > 0);
}

export function updateSummary(previous: TroubleSummary | undefined, report: DayReport, replaced: DayReport | undefined, now: number,
  records: { peak: number | null; worstDelayMs: number | null }): TroubleSummary {
  const running = previous?.running ?? { firstDate: report.date, lastCompletedDate: report.date, peak: null, worstDelayMs: null,
    busDays: null, late5BusDays: null, late10BusDays: null, daysWithBusCounts: 0,
    measuredBusDays: 0, unknownLatenessBusDays: 0, stopSamples: 0,
    includedDays: 0, partialDays: 0, missingDays: 0, lowerBound: false, missingRanges: [], rush: [] };
  if (replaced) changeTotals(running, replaced, -1);
  changeTotals(running, report, 1);
  if (!running.daysWithBusCounts) running.busDays = null;
  if (!running.measuredBusDays) { running.late5BusDays = null; running.late10BusDays = null; }
  adjustRanges(running.missingRanges, report.date, report.coverage.status === 'missing');
  const latestDay = previous && previous.latestDay.date > report.date ? previous.latestDay : report;
  running.lastCompletedDate = latestDay.date;
  running.peak = records.peak;
  running.worstDelayMs = records.worstDelayMs;
  running.lowerBound = running.partialDays > 0 || running.missingDays > 0;
  return { methodVersion: METHOD_VERSION, computedAt: now, source: SOURCE, latestDay, running, weather: unavailable, miles: unavailable };
}

// Reject the entire record on an unknown key or an unexpected type/value. No storage error, private
// scratch or uncontrolled string is forwarded, including on an old/malformed stored summary.
type Validator = (value: unknown) => boolean;
const shape = (fields: Record<string, Validator>): Validator => (value) => {
  const row = object(value);
  return !!row && Object.keys(row).length === Object.keys(fields).length
    && Object.entries(fields).every(([key, test]) => Object.hasOwn(row, key) && test(row[key]));
};
const oneOf = (...values: readonly unknown[]): Validator => (value) => values.includes(value);
const count: Validator = (v) => integer(v) && v >= 0;
const positive: Validator = (v) => integer(v) && v > 0;
const bool = oneOf(true, false);
const maybe = (test: Validator): Validator => (value) => value === null || test(value);
const array = (test: Validator, max: number): Validator => (value) => Array.isArray(value) && value.length <= max && value.every(test);
const date: Validator = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && validServiceDate(v.replaceAll('-', ''));
const rate = maybe((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1);
const groupCounts = { measuredBuses: count, late5: count, late10: count };
const dailyCounts = shape({ ...groupCounts, worstDelayMs: maybe(positive) });
const groupIdentity = { route: isTroubleRoute, direction: oneOf(0, 1), dayType: oneOf(...DAY_TYPES) };
const day = shape({ date, busesSeen: maybe(count), peak: maybe(count), late5: maybe(count), late10: maybe(count),
  worstDelayMs: maybe(positive), worstDelayMinutes: maybe(count), measuredBuses: count, unknownLatenessBuses: count, stopSamples: count,
  coverage: shape({ status: oneOf('partial', 'complete', 'missing'), polls: count, usablePolls: count, gaps: count, exclusions: count,
    predictionOmissions: count, archiveGaps: count, continuity: oneOf('seeded', 'uncertain') }),
  rush: array(shape({ ...groupIdentity, rush: dailyCounts, normal: dailyCounts, comparison: oneOf('ready', 'incomplete', 'insufficient'),
    rushLate5Rate: rate, normalLate5Rate: rate, rushLate10Rate: rate, normalLate10Rate: rate }), 2 * TROUBLE_ROUTES.length * DAY_TYPES.length),
});
const disabledMetric = shape({ status: oneOf('unavailable') });
export function parseTroubleDay(json: unknown): DayReport | undefined {
  if (typeof json !== 'string' || json.length > DAY_ROW_LIMIT) return;
  try {
    const value: unknown = JSON.parse(json);
    if (day(value)) return value as DayReport;
  } catch { /* Unavailable. */ }
}
const summary = shape({ methodVersion: oneOf(METHOD_VERSION), computedAt: positive, source: shape({ en: oneOf(SOURCE.en), es: oneOf(SOURCE.es) }),
  latestDay: day, running: shape({ ...Object.fromEntries(countFields.map((field) => [field, count])),
    firstDate: date, lastCompletedDate: date, busDays: maybe(count), late5BusDays: maybe(count), late10BusDays: maybe(count),
    peak: maybe(count), worstDelayMs: maybe(positive), lowerBound: bool,
    missingRanges: array(shape({ first: date, last: date }), 3000),
    rush: array(shape({ ...groupIdentity, rush: shape(groupCounts), normal: shape(groupCounts) }), 2 * TROUBLE_ROUTES.length * DAY_TYPES.length),
  }), weather: disabledMetric, miles: disabledMetric,
});
export function parseTroubleSummary(json: unknown): TroubleSummary | undefined {
  if (typeof json !== 'string' || json.length > SUMMARY_LIMIT || new TextEncoder().encode(json).byteLength > SUMMARY_LIMIT) return;
  try {
    const value: unknown = JSON.parse(json);
    if (summary(value)) return value as TroubleSummary;
  } catch { /* Unavailable. */ }
}
