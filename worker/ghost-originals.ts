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
import { RAW_PACK_MAX_BYTES, RAW_PACK_NAME, RAW_PACK_QUARTER_MS, readRawPack } from '../src/domain/rawPack';
import { addDays, localYmd, parseYmd, zonedWallTime } from '../src/domain/time';

export const ORIGINALS_PER_STEP = 20;
/** Room to finish an open pack (30 answers), so no pack is read twice. */
export const PACKED_PER_STEP = 2 * ORIGINALS_PER_STEP;
const MANIFEST = '.manifest.json';
const KEY = /^(\d{13})-([a-f0-9]{64})\.json\.gz(?:\.manifest\.json)?$/;
const MAX_RAW = 16_000_000;
const MINUTE = 60_000;
const FEED = 'busdv-poll';
const quarter = (at: number) => Math.floor(at / RAW_PACK_QUARTER_MS) * RAW_PACK_QUARTER_MS;
export type OriginalRange = { from: number; to: number };
/** `bad` names the packs of the open quarter already reported as unreadable, so a resumed step reports each one once. */
export type OriginalsCursor = { partition: string; after?: string; bad?: string[] };
export type OriginalError = 'manifest-missing' | 'bundle-missing' | 'bundle-invalid' | 'checksum-mismatch' | 'bundle-gap' | 'board-unreadable' | 'board-gap' | 'too-many';
type Entry = Parameters<typeof busDvBoardSightings>[0][number] & { mode?: string };
type Receipt = { at: number; position: string; hash: string };
type Original = { entries: Entry[]; rawBytes: number } | OriginalError;
type IO = ReturnType<typeof archiveIO>;
type Get = (key: string, cap: number) => Promise<Uint8Array<ArrayBuffer> | null | undefined>;
type Pack = { key: string; first: number; last: number; hash: string };
type PackedAnswer = ReturnType<typeof readRawPack<ArrayBuffer>>['answers'][number];
type PackedReceipt = { row: Receipt; answer: PackedAnswer };
type Ready = { position: string; row: Receipt; packed?: { answer: PackedReceipt['answer']; rest: Iterator<PackedReceipt> } };
type Candidate = Ready | { position: string; pack: Pack };
const receipt = (prefix: string, at: number, hash: string): Receipt =>
  ({ at, position: `${prefix}${at}-${hash}.json.gz${MANIFEST}`, hash });
const decode = (body: ArrayBuffer | Uint8Array<ArrayBuffer>): unknown =>
  JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
export const originalsCursor = (range: OriginalRange): OriginalsCursor => ({ partition: utcDate(range.from) });
export const nextOriginalPartition = (partition: string) =>
  utcDate(Date.parse(partition + 'T00:00:00Z') + 86_400_000);

export class GhostOriginals {
  constructor(private readonly bucket: ArchiveReader) {}

  async step(range: OriginalRange, cursor: OriginalsCursor, deadline: number,
    take: (at: number, value: Original) => boolean | Promise<boolean>,
    /** Pays for one more listing. The caller has paid for the first. */
    listMore: () => boolean = () => true,
  ): Promise<{ done: boolean; cursor: OriginalsCursor; processed: number; error?: ArchiveFailure }> {
    const io = archiveIO(deadline), prefix = `raw/v1/${cursor.partition}/${FEED}/`;
    const dayStart = Date.parse(cursor.partition + 'T00:00:00Z');
    const cursorTime = cursor.after?.startsWith(prefix) && /^(\d{13})-/.exec(cursor.after.slice(prefix.length));
    const from = Math.max(dayStart, range.from, cursorTime ? Number(cursorTime[1]) : 0);
    // A bare time sorts before both kinds of key at the quarter boundary.
    const startAfter = prefix + quarter(from);
    const next = { ...cursor };
    let processed = 0, gets = 0;
    const stopped = (error?: ArchiveFailure) => ({ done: false, cursor: next, processed, error });
    const get: Get = (key, cap) => this.get(key, cap, io, () => { gets++; });
    try {
      let listing = await io(() => this.bucket.list({ prefix, startAfter, limit: 1000 }));
      const objects = [...listing.objects];
      let lastKey = objects.at(-1)?.key ?? prefix;
      const complete = (at: number) => !listing.truncated || lastKey >= prefix + (quarter(at) + RAW_PACK_QUARTER_MS) + '-';
      // The first quarter that holds anything must be whole, or a crowded one would never be read at all.
      const first = Math.max(from, Number(/^\d{13}/.exec(objects[0]?.key.slice(prefix.length) ?? '')?.[0] ?? 0));
      while (quarter(first) <= quarter(range.to) && !complete(first) && listing.objects.length) {
        if (!listMore()) return stopped();
        const after = lastKey;
        listing = await io(() => this.bucket.list({ prefix, startAfter: after, limit: 1000 }));
        objects.push(...listing.objects);
        lastKey = objects.at(-1)!.key;
      }
      const quarters = new Map<number, Map<string, Candidate>>();
      const unused = (row: Receipt) => row.at >= from && row.at <= range.to && (!next.after || row.position > next.after);
      for (const { key } of objects) {
        if (!key.startsWith(prefix)) continue;
        const name = key.slice(prefix.length), pack = RAW_PACK_NAME.exec(name), single = pack ? null : KEY.exec(name);
        const at = Number((pack ?? single)?.[1]);
        if (!Number.isFinite(at) || utcDate(at) !== cursor.partition || at > range.to || !complete(at)) continue;
        const clock = quarter(at);
        let files = quarters.get(clock);
        if (!files) quarters.set(clock, files = new Map());
        if (pack) {
          const last = Number(pack[2]);
          if (Math.max(at, last) >= from && !next.bad?.includes(pack[3]!)) files.set(key, { position: `${prefix}${Math.max(at, from)}-`,
            pack: { key, first: at, last, hash: pack[3]! } });
        } else if (single) {
          // Either half in the listing is enough to look for both objects.
          const row = receipt(prefix, at, single[2]!);
          if (unused(row)) files.set(row.position, { position: row.position, row });
        }
      }
      for (const [clock, files] of quarters) {
        const queue = [...files.values()].sort((a, b) => a.position < b.position ? 1 : a.position > b.position ? -1 : 0);
        const enqueue = (rest: Iterator<PackedReceipt>) => {
          const item = rest.next();
          if (item.done) return;
          const { row, answer } = item.value;
          const index = queue.findIndex(candidate => candidate.position <= row.position);
          queue.splice(index < 0 ? queue.length : index, 0, { position: row.position, row, packed: { answer, rest } });
        };
        while (queue.length) {
          if (performance.now() >= deadline) return stopped();
          const candidate = queue.pop()!;
          if ('pack' in candidate) {
            if (processed >= ORIGINALS_PER_STEP || gets >= 2 * ORIGINALS_PER_STEP) return stopped();
            // A pack's first time is a lower bound. Its actual next answer joins the merge after the read.
            // Every pack still being read stays whole in memory. The writer never overlaps packs, so past one full pack
            // of them something is wrong: say so and leave the rest closed, before a Worker's 128 MB runs out (CodeRabbit, #587).
            const held = queue.reduce((sum, item) => sum + ('row' in item && item.packed ? item.packed.answer.gzip.buffer.byteLength : 0), 0);
            const answers = held >= RAW_PACK_MAX_BYTES ? 'too-many' : await this.openPack(candidate.pack, get, io);
            if (typeof answers !== 'string') enqueue(this.packedReceipts(prefix, answers, unused));
            else {
              // Reported at once: whatever this pack still held from here on is lost. `bad` keeps it from being opened again.
              if (performance.now() >= deadline) return stopped();
              if (!await take(Math.max(candidate.pack.first, from), answers)) return stopped();
              processed++;
              next.bad = [...next.bad ?? [], candidate.pack.hash];
              if (!next.after || candidate.position > next.after) next.after = candidate.position;
            }
            continue;
          }
          const { row, packed } = candidate;
          if (unused(row)) {
            // The clock stands still while a Worker computes, so packed answers need a count of their own too.
            if (processed >= (packed ? PACKED_PER_STEP : ORIGINALS_PER_STEP)
              || (!packed && gets + 2 > 2 * ORIGINALS_PER_STEP)) return stopped();
            const answer = packed?.answer;
            const value = answer ? await this.verify(row, answer.manifest, async () => answer.gzip, io) : await this.read(row, get, io);
            if (performance.now() >= deadline) return stopped();
            if (!await take(row.at, value)) return stopped();
            processed++;
            next.after = row.position;
          }
          if (packed) enqueue(packed.rest);
        }
        // This quarter is used up. A bare next quarter sorts after all its files, so its packs are not opened again.
        if (clock + RAW_PACK_QUARTER_MS - 1 <= range.to) {
          next.after = prefix + (clock + RAW_PACK_QUARTER_MS) + '-';
          delete next.bad;
        }
      }
      if (complete(Math.min(range.to, dayStart + 86_400_000 - 1))) {
        if (cursor.partition === utcDate(range.to)) return { done: true, cursor: next, processed };
        return { done: false, cursor: { partition: nextOriginalPartition(cursor.partition) }, processed };
      }
      return stopped(processed || next.after !== cursor.after ? undefined : new ArchiveFailure('archive-retry'));
    } catch (failure) {
      if (!(failure instanceof ArchiveFailure)) throw failure;
      return stopped(failure);
    }
  }

  private async get(key: string, cap: number, io: IO, count: () => void) {
    const file = await io(() => { count(); return this.bucket.get(key); });
    if (!file) return null;
    if (!integer(file.size) || file.size < 1 || file.size > cap) return;
    const bytes = await io(() => file.arrayBuffer());
    if (bytes.byteLength === file.size) return new Uint8Array(bytes);
  }

  private async openPack(pack: Pack, get: Get, io: IO): Promise<PackedAnswer[] | OriginalError> {
    const bytes = await get(pack.key, RAW_PACK_MAX_BYTES);
    if (bytes === null) return 'bundle-missing';
    if (!bytes) return 'bundle-invalid';
    if (await io(() => sha256BytesHex(bytes)) !== pack.hash) return 'checksum-mismatch';
    try {
      const { feed, answers } = readRawPack(bytes);
      if (feed !== FEED || answers[0]!.manifest.receivedAt !== pack.first || answers.at(-1)!.manifest.receivedAt !== pack.last
        || quarter(pack.first) !== quarter(pack.last)) return 'bundle-invalid';
      return answers;
    } catch { return 'bundle-invalid'; }
  }

  private *packedReceipts(prefix: string, answers: PackedAnswer[], unused: (row: Receipt) => boolean): Generator<PackedReceipt> {
    for (const answer of answers) {
      const row = receipt(prefix, answer.manifest.receivedAt, answer.manifest.sha256);
      if (unused(row)) yield { row, answer };
    }
  }

  private async read(row: Receipt, get: Get, io: IO): Promise<Original> {
    const manifest = await get(row.position, 4096);
    if (manifest === null) return 'manifest-missing';
    if (!manifest) return 'bundle-invalid';
    let info;
    try { info = object(decode(manifest)); } catch { return 'bundle-invalid'; }
    return this.verify(row, info, () => get(row.position.slice(0, -MANIFEST.length), MAX_RAW + 65_536), io);
  }

  private async verify(row: Receipt, info: Record<string, unknown> | undefined,
    getGzip: () => Promise<Uint8Array<ArrayBuffer> | null | undefined>, io: IO): Promise<Original> {
    if (!info || info.v !== 1 || info.feed !== FEED || info.count !== 1 || info.receivedAt !== row.at
      || info.upstreamHeaderTimestamp !== null || info.label !== undefined || !integer(info.rawBytes)
      || info.rawBytes < 1 || info.rawBytes > MAX_RAW || !integer(info.gzipBytes)
      || !/^[a-f0-9]{64}$/.test(String(info.gzipSHA256))) return 'bundle-invalid';
    if (info.sha256 !== row.hash) return 'checksum-mismatch';
    const gzip = await getGzip();
    if (gzip === null) return 'bundle-missing';
    if (!gzip || gzip.byteLength > MAX_RAW + 65_536 || gzip.byteLength !== info.gzipBytes) return 'bundle-invalid';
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
