import { sha256BytesHex } from './archive-digest';
import { gunzipCapped } from './bounded-body';
import type { ArchiveReader } from './arrival-backfill';
import { BOARD_TARGET_MS, busDvBoardSightings } from './busdv-archive';
import { HISTORY_INTERVAL_MS } from './history-journal';
import { BOARD_LOOKBACK_MS, type RebuiltBoardSpan } from './ghost-board-store';
import { EASTERN, GHOST_AFTER_MS, GHOST_BEFORE_MS, ghostBucket, ghostBusId, type GhostTrips } from './ghost-rollup';
import { CLOCK_SKEW_MS } from './normalize';
import { ArchiveFailure, archiveIO } from './transit-trouble-archive';
import { MAX_POLL_GAP, integer, object, utcDate, type TroubleBatch } from './transit-trouble-reducer';
import { LIVE_MAX_AGE_MS, LIVE_SOURCE } from '../src/domain/liveBus';
import { addDays, localYmd, parseYmd, zonedWallTime } from '../src/domain/time';

export const ORIGINALS_PER_STEP = 20;
const MANIFEST = '.manifest.json';
const KEY = /^(\d{13})-([a-f0-9]{64})\.json\.gz(?:\.manifest\.json)?$/;
const MAX_RAW = 16_000_000;
const MINUTE = 60_000;
export type OriginalRange = { from: number; to: number };
export type OriginalsCursor = { partition: string; after?: string };
export type OriginalError = 'manifest-missing' | 'bundle-missing' | 'bundle-invalid' | 'checksum-mismatch' | 'bundle-gap' | 'board-unreadable' | 'board-gap' | 'too-many';
type Entry = Parameters<typeof busDvBoardSightings>[0][number] & { mode?: string };
type Receipt = { at: number; key: string; hash: string };
type Original = { entries: Entry[]; rawBytes: number } | OriginalError;
export const originalsCursor = (range: OriginalRange): OriginalsCursor => ({ partition: utcDate(range.from) });
export const nextOriginalPartition = (partition: string) =>
  utcDate(Date.parse(partition + 'T00:00:00Z') + 86_400_000);

/** The raw writer names originals and manifests independently. Either listing entry is enough to detect a missing half. */
export class GhostOriginals {
  constructor(private readonly bucket: ArchiveReader) {}

  async step(range: OriginalRange, cursor: OriginalsCursor, deadline: number,
    take: (at: number, value: Original) => boolean | Promise<boolean>) {
    const io = archiveIO(deadline);
    const prefix = `raw/v1/${cursor.partition}/busdv-poll/`;
    const startAfter = cursor.after ?? (cursor.partition === utcDate(range.from) ? prefix + (range.from - 1) + '-~' : undefined);
    const next = { ...cursor };
    let processed = 0, pastEnd = false;
    const listing = await io(() => this.bucket.list({ prefix, startAfter, limit: 2 * ORIGINALS_PER_STEP }));
    const receipts = new Map<string, Receipt>();
    for (const { key } of listing.objects) {
      const match = key.startsWith(prefix) && KEY.exec(key.slice(prefix.length));
      if (!match || utcDate(Number(match[1])) !== cursor.partition) continue;
      const at = Number(match[1]);
      if (at < range.from) continue;
      if (at > range.to) { pastEnd = true; break; }
      const original = key.endsWith(MANIFEST) ? key.slice(0, -MANIFEST.length) : key;
      receipts.set(original, { at, key: original, hash: match[2]! });
    }
    let error: ArchiveFailure | undefined;
    for (const row of receipts.values()) {
      if (processed === ORIGINALS_PER_STEP || performance.now() >= deadline) break;
      try {
        if (!await take(row.at, await this.read(row, io))) break;
      } catch (failure) {
        if (!(failure instanceof ArchiveFailure)) throw failure;
        error = failure;
        break;
      }
      processed++;
      next.after = row.key + MANIFEST;
    }
    if (processed === receipts.size) {
      if (pastEnd || !listing.truncated) {
        if (cursor.partition === utcDate(range.to)) return { done: true, cursor: next, processed };
        return { done: false, cursor: { partition: nextOriginalPartition(cursor.partition) }, processed };
      }
      const last = listing.objects.at(-1)?.key;
      if (last && (!next.after || last > next.after)) next.after = last;
      if (next.after === cursor.after) error = new ArchiveFailure('archive-retry');
    }
    return { done: false, cursor: next, processed, error };
  }

  private async read(row: Receipt, io: ReturnType<typeof archiveIO>): Promise<Original> {
    const get = async (key: string, cap: number) => {
      const file = await io(() => this.bucket.get(key));
      if (!file) return null;
      if (!integer(file.size) || file.size < 1 || file.size > cap) return;
      const bytes = await io(() => file.arrayBuffer());
      if (bytes.byteLength === file.size) return bytes;
    };
    const decode = (body: ArrayBuffer | Uint8Array<ArrayBuffer>) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    const manifest = await get(row.key + MANIFEST, 4096);
    if (manifest === null) return 'manifest-missing';
    if (!manifest) return 'bundle-invalid';
    let info;
    try { info = object(decode(manifest)); } catch { return 'bundle-invalid'; }
    if (!info || info.v !== 1 || info.feed !== 'busdv-poll' || info.count !== 1 || info.receivedAt !== row.at
      || info.upstreamHeaderTimestamp !== null || info.label !== undefined || !integer(info.rawBytes)
      || info.rawBytes < 1 || info.rawBytes > MAX_RAW || !integer(info.gzipBytes)
      || !/^[a-f0-9]{64}$/.test(String(info.gzipSHA256))) return 'bundle-invalid';
    if (info.sha256 !== row.hash) return 'checksum-mismatch';
    const gzip = await get(row.key, MAX_RAW + 65_536);
    if (gzip === null) return 'bundle-missing';
    if (!gzip || gzip.byteLength !== info.gzipBytes) return 'bundle-invalid';
    if (await io(() => sha256BytesHex(gzip)) !== info.gzipSHA256) return 'checksum-mismatch';
    let raw;
    try { raw = await gunzipCapped(gzip, info.rawBytes, read => io(() => read().catch(() => { throw new Error('gzip-invalid'); })), true); }
    catch (error) {
      if (error instanceof ArchiveFailure && error.reason === 'step-limit') throw error;
      return 'bundle-invalid';
    }
    if (raw.byteLength !== info.rawBytes || await io(() => sha256BytesHex(raw)) !== row.hash) return 'checksum-mismatch';
    try {
      const bundle = object(decode(raw));
      if (bundle?.v !== 1 || bundle.source !== 'NJ Transit BUSDV2' || !Array.isArray(bundle.responses)
        || !bundle.responses.length || !bundle.responses.every(entry => entry && typeof entry.method === 'string'
          && typeof entry.status === 'string' && integer(entry.receivedAt) && entry.receivedAt > 0 && entry.receivedAt <= row.at)
        || !bundle.responses.some(entry => entry.receivedAt === row.at)) return 'bundle-invalid';
      return { entries: bundle.responses, rawBytes: raw.byteLength };
    } catch { return 'bundle-invalid'; }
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
