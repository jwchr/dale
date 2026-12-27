import type { ArchiveReader } from './arrival-backfill';
import { BOARD_TARGET_MS, busDvBoardSightings } from './busdv-archive';
import { HISTORY_INTERVAL_MS } from './history-journal';
import { BOARD_LOOKBACK_MS, type RebuiltBoardSpan } from './ghost-board-store';
import { EASTERN, GHOST_AFTER_MS, GHOST_BEFORE_MS, ghostBucket, ghostBusId, type GhostTrips } from './ghost-rollup';
import { CLOCK_SKEW_MS } from './normalize';
import { MAX_POLL_GAP, integer, object, type TroubleBatch } from './transit-trouble-reducer';
import { LIVE_MAX_AGE_MS, LIVE_SOURCE } from '../src/domain/liveBus';
import { addDays, localYmd, parseYmd, zonedWallTime } from '../src/domain/time';

import { RawOriginals, decodeOriginalJson, type OriginalRange, type OriginalsCursor, type RawOriginalError } from './raw-originals';

export { originalsCursor, nextOriginalPartition, type OriginalRange, type OriginalsCursor } from './raw-originals';
/** A quarter hour of polls, so a step also opens just one pack. */
export const ORIGINALS_PER_STEP = 30;
/** Room to finish an open pack (30 answers), so no pack is read twice. */
export const PACKED_PER_STEP = 2 * ORIGINALS_PER_STEP;
const MINUTE = 60_000;
export type OriginalError = RawOriginalError | 'bundle-gap' | 'board-unreadable' | 'board-gap';
type Entry = Parameters<typeof busDvBoardSightings>[0][number] & { mode?: string };
type BoardOriginal = { entries: Entry[]; rawBytes: number };
type Original = BoardOriginal | OriginalError;

export class GhostOriginals extends RawOriginals<BoardOriginal> {
  constructor(bucket: ArchiveReader) {
    super(bucket, {
      feed: 'busdv-poll', extension: 'json.gz', maxRaw: 16_000_000,
      singlePerStep: ORIGINALS_PER_STEP, packedPerStep: PACKED_PER_STEP, readAhead: 4,
      validTimestamp: timestamp => timestamp === null,
      decode(raw, at) {
        const bundle = object(decodeOriginalJson(raw));
        if (bundle?.v !== 1 || bundle.source !== 'NJ Transit BUSDV2' || !Array.isArray(bundle.responses)
          || !bundle.responses.length || !bundle.responses.every(entry => entry && typeof entry.method === 'string'
            && typeof entry.status === 'string' && integer(entry.receivedAt) && entry.receivedAt > 0 && entry.receivedAt <= at)
          || !bundle.responses.some(entry => entry.receivedAt === at)) return;
        return { entries: bundle.responses, rawBytes: raw.byteLength };
      },
    });
  }
}

export function boardRange(trips: GhostTrips, neighbors: GhostTrips): RebuiltBoardSpan | undefined {
  const times = Object.values({ ...trips, ...neighbors }).map(trip => trip.scheduledAt);
  if (times.length) return { from: Math.min(...times) - BOARD_LOOKBACK_MS, to: Math.max(...times) + GHOST_AFTER_MS, complete: true };
}

export type BoardRebuild = { span: RebuiltBoardSpan; cursor: OriginalsCursor; lastAt?: number; verified?: number; samples: Record<string, number> };
export function rebuildBoardBundle(rebuild: BoardRebuild, at: number, value: Original, origins: ReadonlyMap<string, readonly string[]>,
  note: (reason: OriginalError) => void) {
  if (at - (rebuild.lastAt ?? rebuild.span.from) > MAX_POLL_GAP) note('bundle-gap');
  rebuild.lastAt = at;
  if (typeof value === 'string') { note(value); return []; }
  rebuild.verified = (rebuild.verified ?? 0) + 1;
  // A poll can straddle the lower bound. Only samples inside the rebuilt span qualify.
  const entries = value.entries.filter(entry => {
    if (entry.method !== 'getBusDV' || entry.status !== 'ok' || entry.receivedAt < rebuild.span.from) return false;
    if (typeof entry.stop === 'string') return true;
    note('board-unreadable');
    return false;
  });
  const gap = () => note('board-unreadable');
  try {
    return busDvBoardSightings(entries, gap, (stop, received) => {
      for (const origin of origins.get(stop) ?? []) {
        const key = ':' + origin, prior = rebuild.samples[key] ?? rebuild.span.from;
        if (received - prior > BOARD_TARGET_MS + HISTORY_INTERVAL_MS) note('board-gap');
        rebuild.samples[key] = Math.max(prior, received);
      }
    });
  } catch (error) {
    note(error instanceof Error && ['ghost-board-bundle-limit', 'ghost-board-row-limit'].includes(error.message) ? 'too-many' : 'board-unreadable');
    return [];
  }
}

export function finishBoardRebuild(rebuild: BoardRebuild, origins: Iterable<string>, note: (reason: OriginalError) => void) {
  if (rebuild.span.to - (rebuild.lastAt ?? rebuild.span.from) > MAX_POLL_GAP) note('bundle-gap');
  for (const origin of origins) {
    if (rebuild.span.to - (rebuild.samples[':' + origin] ?? rebuild.span.from) > BOARD_TARGET_MS + HISTORY_INTERVAL_MS) note('board-gap');
  }
}

export type SecondRange = OriginalRange;
export function secondRanges(trips: GhostTrips): SecondRange[] {
  const ranges: SecondRange[] = [];
  for (const trip of Object.values(trips)) {
    if (!['neither', 'boardNoGps'].includes(ghostBucket(trip))) continue;
    const from = trip.scheduledAt - GHOST_BEFORE_MS, to = trip.scheduledAt + GHOST_AFTER_MS;
    const date = localYmd(from, EASTERN);
    if (![date, addDays(date, 1)].some(d => from <= zonedWallTime(...parseYmd(d), 4, 0, EASTERN)
      && to >= zonedWallTime(...parseYmd(d), 0, 0, EASTERN))) continue;
    ranges.push({ from: from - 2 * MINUTE, to });
  }
  const merged: SecondRange[] = [];
  for (const range of ranges.sort((a, b) => a.from - b.from)) {
    const last = merged.at(-1);
    if (last && range.from - last.to <= 5 * MINUTE) last.to = Math.max(last.to, range.to);
    else merged.push(range);
  }
  return merged;
}

export type MainReports = { buses: Record<string, number>; trips: Record<string, number> };
export const mainReports = (): MainReports => ({ buses: {}, trips: {} });
/** Census preserves unchanged reports and names even when a position was rejected or omitted. */
export function mainReportBatch(batch: TroubleBatch, reports: MainReports) {
  if (batch.quality.feedState !== 'ok') return;
  const add = (row: Record<string, unknown> | undefined) => {
    if (!row) return;
    const bus = ghostBusId(row.vehicleId);
    const at = row.sourceAt ?? row.observedAt ?? batch.receivedAt;
    if (!bus || !integer(at) || at > batch.receivedAt + CLOCK_SKEW_MS || batch.receivedAt - at > LIVE_MAX_AGE_MS) return;
    const trip = typeof row.tripId === 'string' ? row.tripId : typeof row.tripInstanceId === 'string'
      ? row.tripInstanceId.slice(0, row.tripInstanceId.lastIndexOf('@')) : undefined;
    reports.buses[':' + bus] = Math.max(at, reports.buses[':' + bus] ?? 0);
    if (trip) reports.trips[':' + trip] = Math.max(at, reports.trips[':' + trip] ?? 0);
  };
  for (const row of batch.census ?? []) add(object(row));
  for (const value of batch.records) {
    const record = object(value);
    if (record?.source === LIVE_SOURCE && record.feedVersion === batch.feedVersion && record.receivedAt === batch.receivedAt)
      add(object(record.observation));
  }
}

export function pruneMainReports(reports: MainReports, at: number) {
  for (const times of [reports.buses, reports.trips])
    for (const [key, seen] of Object.entries(times)) if (at - seen > LIVE_MAX_AGE_MS) delete times[key];
}
