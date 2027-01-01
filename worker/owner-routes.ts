import { validServiceDate } from '../src/domain/liveBus';
import { addDays, formatTime12, localYmd } from '../src/domain/time';
import type { Dataset } from '../src/domain/types';
import { DAY_TYPES, EASTERN, GHOST_BUCKETS, RETIRED_HOLIDAY_DAYS, ghostRunsComplete, ghostRunsCurrent, TROUBLE_ROUTES, appendGhostRuns, isTroubleRoute, oftenMissingRuns,
  type GhostRunsCheckpoint, type GhostGroup, type GhostRollup, type TroubleRoute } from './ghost-rollup';
import type { HistoryBucket } from './history-archive';
import { isoDate, object } from './transit-trouble-reducer';

export const OWNER_ROUTES_PATH = '/v1/owner/routes';
export const GHOST_ROLLUP_MAX_BYTES = 1_000_000;
const READ_TIMEOUT_MS = 4_000;
export type GhostRollupVersion = 1 | 2;
export const rollupKey = (date: string, version: GhostRollupVersion = 2) => `rollups/v${version}/${date}.json`;
export const privateOwnerHeaders = { 'cache-control': 'private, no-store', 'vary': 'Authorization', 'x-content-type-options': 'nosniff' };
export const ownerRoutesError = (error: string, status: number) => Response.json({ error }, { status, headers: privateOwnerHeaders });

type OwnerRoutesQuery = { route: TroubleRoute; days: number };
export type GhostSkippedDay = { date: string; reason: 'prior-rollup-pending' | 'storage-limit' | 'context-limit' | 'schedule-context-unavailable' | 'archive-timeout' | 'rollup-invalid' | 'boards-expired' | 'archive-errors';
  /** When the day got its second try from the saved originals, and that the try wrote its count too late for the run history. */
  retriedAt?: number; filled?: true;
  /** This version of the recount has had its turn; a day tried only by an older Worker gets another. */
  recounted?: true;
  /** The day had its try by a Worker that compares both schedules of a switch day, so it is not tried again for that reason: `true` by
   *  one that took another gate, or a change at another hour, for another plan; 2 by one that does not. */
  schedulesCompared?: true | 2;
  /** When a day the archive would not save or read back gets its one more turn; 0 once that turn is used. */
  againAt?: number;
  /** When it was last given up. A recount can be given up weeks after its day, so the real-data check goes by this. */
  at?: number };
export function ownerRoutesQuery(url: URL): OwnerRoutesQuery | undefined {
  const p = url.searchParams, route = p.get('route'), days = p.get('days') ?? '7';
  if (url.href.length > 512 || p.getAll('route').length !== 1 || p.getAll('days').length > 1
    || [...p.keys()].some(key => key !== 'route' && key !== 'days') || !isTroubleRoute(route) || !/^(?:[1-9]|1[0-4])$/.test(days)) return;
  return { route, days: Number(days) };
}

const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const stopId = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
const exact = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
export function parseGhostRollup(value: unknown, date: string, version: GhostRollupVersion = 1): GhostRollup | undefined {
  const data = object(value), shape = ['route', 'direction', 'scheduled', ...GHOST_BUCKETS];
  if (!data || !exact(data, ['date', 'gpsCoverage', 'boardCoverage', 'groups', 'trips', ...(version === 2 ? ['secondFeedRuns'] : [])]) || data.date !== date || !validServiceDate(date.replaceAll('-', ''))
    || (data.gpsCoverage !== 'complete' && data.gpsCoverage !== 'partial' && data.gpsCoverage !== 'missing')
    || (data.boardCoverage !== 'complete' && data.boardCoverage !== 'partial')
    || !Array.isArray(data.groups) || data.groups.length !== 2 * TROUBLE_ROUTES.length || !Array.isArray(data.trips)) return;
  const groups = new Map<string, GhostGroup>();
  // Existing immutable v1 rollups predate the unknown-movement bucket.
  const legacyShape = shape.filter(key => key !== 'gpsUnknown');
  const savedGroups = data.groups.map(item => {
    const group = object(item);
    return version === 1 && group && exact(group, legacyShape) ? { ...group, gpsUnknown: 0 } : item;
  });
  for (const item of savedGroups) {
    const group = object(item);
    if (!group || !exact(group, shape) || !isTroubleRoute(group.route) || (group.direction !== 0 && group.direction !== 1)
      || !count(group.scheduled) || !GHOST_BUCKETS.every(bucket => count(group[bucket]))
      || GHOST_BUCKETS.reduce((total, bucket) => total + (group[bucket] as number), 0) !== group.scheduled) return;
    const id = `${group.route}|${group.direction}`;
    if (groups.has(id)) return;
    groups.set(id, { route: group.route, direction: group.direction, scheduled: 0, moved: 0, gpsNotMoved: 0, boardNoGps: 0, neither: 0, gpsUnknown: 0 });
  }
  let secondFeedRuns = 0;
  for (const item of data.trips) {
    const trip = object(item);
    if (!trip || !exact(trip, ['key', 'scheduledAt', 'bucket', ...(version === 2 ? ['stopNames', ...(Object.hasOwn(trip, 'via') ? ['via'] : [])] : [])]) || !Array.isArray(trip.key) || trip.key.length !== 6
      || !count(trip.scheduledAt) || trip.scheduledAt === 0 || trip.scheduledAt > 8.64e15 || !GHOST_BUCKETS.includes(trip.bucket as never)) return;
    if (version === 2 && (!Array.isArray(trip.stopNames) || trip.stopNames.length !== 2
      || !trip.stopNames.every(name => typeof name === 'string'))) return;
    if (trip.via !== undefined) {
      if (trip.via !== 'busdv2' || trip.bucket === 'neither' || trip.bucket === 'boardNoGps') return;
      secondFeedRuns++;
    }
    const [route, direction, first, last, time, dayType] = trip.key as unknown[];
    if (!isTroubleRoute(route) || (direction !== 0 && direction !== 1) || !stopId(first) || !stopId(last)
      || typeof time !== 'string' || !/^\d{2,}:[0-5]\d(?::[0-5]\d)?$/.test(time) || !DAY_TYPES.includes(dayType as never)) return;
    const group = groups.get(`${route}|${direction}`);
    if (!group) return;
    group.scheduled++;
    group[trip.bucket as typeof GHOST_BUCKETS[number]]++;
  }
  if (version === 2 && data.secondFeedRuns !== secondFeedRuns) return;
  if (savedGroups.some((group: GhostGroup) => shape.slice(2).some(key =>
    groups.get(`${group.route}|${group.direction}`)![key as keyof GhostGroup] !== group[key as keyof GhostGroup]))) return;
  return { ...data, groups: savedGroups } as GhostRollup;
}

export async function readGhostRollupVersion(bucket: Pick<HistoryBucket, 'get'>, date: string, version: GhostRollupVersion) {
  const file = await bucket.get(rollupKey(date, version));
  if (!file) return null;
  if (file.size < 1 || file.size > GHOST_ROLLUP_MAX_BYTES) throw new Error('ghost-rollup-size');
  const body = await file.arrayBuffer();
  if (body.byteLength !== file.size) throw new Error('ghost-rollup-truncated');
  let saved: unknown;
  try { saved = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)); } catch { /* Not a saved count: invalid below. */ }
  const rollup = parseGhostRollup(saved, date, version);
  if (!rollup) throw new Error('ghost-rollup-invalid');
  return { ...rollup, version };
}

export async function readGhostRollup(bucket: Pick<HistoryBucket, 'get'>, date: string) {
  return await readGhostRollupVersion(bucket, date, 2) ?? await readGhostRollupVersion(bucket, date, 1);
}

export function ownerRollupDates(now: number, requested: number) {
  const today = localYmd(now, EASTERN);
  return Array.from({ length: requested }, (_, i) => isoDate(addDays(today, -1 - i)));
}

export async function readOwnerRoutes(bucket: Pick<HistoryBucket, 'get'>, ds: Dataset, query: OwnerRoutesQuery, now: number,
  boardIndex?: { lastFailureAt?: number; trackedSince: number }, checkpoint?: GhostRunsCheckpoint, skippedDays?: readonly (string | GhostSkippedDay)[]) {
  const dates = ownerRollupDates(now, query.days);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('ghost-rollup-timeout')), READ_TIMEOUT_MS);
    });
    const beforeWindow = isoDate(addDays(dates.at(-1)!.replaceAll('-', ''), -1));
    // Run history restarts when the miss rule changes; until every erased key settles it may lack misses.
    let oftenMissingHistoryIncomplete = !checkpoint?.through || checkpoint.through < beforeWindow || !ghostRunsComplete(checkpoint, query.route);
    const rollups = await Promise.all(dates.map(date => Promise.race([readGhostRollup(bucket, date), timeout])));
    const stops = new Map(ds.stops.map(stop => [stop.id, stop.name]));
    // Runs judged under an older rule, or behind an older Worker's days, are never mixed with this rule's (Neon #525 round 3).
    const current = checkpoint && ghostRunsCurrent(checkpoint) ? checkpoint : undefined;
    const recent = current ? structuredClone(current.runs) : {};
    const missing = new Map((skippedDays ?? []).map(day => typeof day === 'string'
      ? [day, 'prior-rollup-pending'] as const : [day.date, day.reason] as const));
    // The response lists newest first. Fold only newer archive days, in chronological order.
    for (const [i, day] of [...rollups.entries()].reverse()) {
      // An unwritten day newer than the checkpoint (a pending or retrying rollup) leaves the flags without it.
      if (!day || day.version === 1) {
        if (day?.version === 1 || !current?.through || dates[i]! > current.through) oftenMissingHistoryIncomplete = true;
        continue;
      }
      if (!current?.through || day.date > current.through) { missing.delete(day.date); appendGhostRuns(recent, day, stops); }
    }
    if (missing.size && !oftenMissingHistoryIncomplete) {
      // A run stored for the date proves its whole archived roster was applied. Seven newer runs
      // bound a known key's flags, but an uncovered day could hide a key absent from the checkpoint.
      const covered = new Set(Object.values(checkpoint?.runs ?? {}).flatMap(group => group.runs.map(([date]) => date)));
      const oldest = isoDate(addDays(dates[0]!.replaceAll('-', ''), -RETIRED_HOLIDAY_DAYS));
      oftenMissingHistoryIncomplete = [...missing.keys()].some(date => date >= oldest && date <= dates[0]! && !covered.has(date));
    }
    const flags = oftenMissingRuns(recent, query.route, dates[0]!);
    return Response.json({ route: query.route, lastBoardIndexFailureAt: boardIndex?.lastFailureAt ?? null,
      // Failure spans are saved with the Worker's state; indexing began at boardIndexFailureTrackedSince.
      boardIndexFailureTrackedSince: boardIndex?.trackedSince ?? null,
      days: dates.map((date, i) => {
        const day = rollups[i];
        const reason = missing.get(date);
        return day ? { date, status: 'available', gpsCoverage: day.gpsCoverage, boardCoverage: day.boardCoverage, version: day.version,
          ...(day.version === 1 ? { label: 'Counted before the second feed' } : { secondFeedRuns: day.secondFeedRuns }), directions: day.groups.filter(group => group.route === query.route) }
          : { date, status: 'missing', ...(reason ? { reason } : {}) };
      }),
      oftenMissingHistoryIncomplete,
      notCovered: dates.filter((_, i) => rollups[i]?.version !== 2 || missing.has(dates[i]!)),
      oftenMissing: flags.map(({ key, scheduledAt, datesMissed, stopNames }) => ({
        route: key[0], direction: key[1], firstStop: stopNames?.[0] ?? stops.get(key[2]) ?? null, lastStop: stopNames?.[1] ?? stops.get(key[3]) ?? null,
        scheduledAt, scheduledTime: formatTime12(scheduledAt, EASTERN), datesMissed,
      })),
    }, { headers: privateOwnerHeaders });
  } catch { return ownerRoutesError('rollup-unavailable', 503); }
  finally { if (timer !== undefined) clearTimeout(timer); }
}
