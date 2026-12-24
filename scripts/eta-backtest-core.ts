import { deriveArrivals, type ArrivalEvent, type Continuity, type GpsContinuity, type SkipReason } from '../src/domain/arrivalConfidence';
import { parseDataset } from '../src/domain/dataset';
import { backtest, clearlyBetter, delaySamples, quantile, realDate } from '../src/domain/etaBacktest';
import type { Dataset } from '../src/domain/types';
import { sha256BytesHex as digest } from '../worker/archive-digest';
import { batchSamples } from '../worker/arrival-confidence';
import { BodyTooLarge, gunzipCapped } from '../worker/bounded-body';
import { MAX_BATCH_BYTES } from '../worker/history-journal';
import { object, readBatch, utcDate } from '../worker/transit-trouble-reducer';

export interface EtaBacktestReader {
  /** One page of at most 1,000 keys; `cursor` asks for the next page, and a returned `cursor` means there is one. */
  list(prefix: string, cursor?: string): Promise<{ objects: readonly (readonly [key: string, size: number])[]; cursor?: string }>;
  get(key: string): Promise<Uint8Array | undefined>;
}

const DEFAULT_READ_CAP = 500_000;
const READ_CAP = Symbol('read-cap');
const DAY_MS = 86_400_000;
const MANIFEST = '.manifest.json';
const RECEIPT_KEY = /^(\d{13})-([a-f0-9]{64})\.json\.gz(?:\.manifest\.json)?$/;
const MAX_CONTEXT_RAW = 16_000_000;
const TIGHT_WINDOW_SECONDS = 60;
type ObjectSkip = 'missing' | 'manifest-mismatch' | 'undecodable' | 'unknown-schedule';
interface Receipt { key: string; attempt: number; hash: string; conflict: boolean }

function decodeArchiveJson(bytes: Uint8Array): unknown {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

export async function scheduleArchiveKey(version: string, hash: string): Promise<string> {
  const versionHash = await digest(new TextEncoder().encode(version));
  return `v1/schedules/${versionHash.slice(0, 24)}/${hash}.json.gz`;
}

function batchReceipts(listing: Awaited<ReturnType<EtaBacktestReader['list']>>['objects'], prefix: string, day: string) {
  const receipts = new Map<number, Receipt>();
  for (const [key] of listing) {
    const match = key.startsWith(prefix) && RECEIPT_KEY.exec(key.slice(prefix.length));
    if (!match) continue;
    const attempt = Number(match[1]);
    if (utcDate(attempt) !== day) continue;
    const original = key.endsWith(MANIFEST) ? key.slice(0, -MANIFEST.length) : key;
    const existing = receipts.get(attempt);
    if (existing) existing.conflict ||= existing.key !== original;
    else receipts.set(attempt, { key: original, attempt, hash: match[2]!, conflict: false });
  }
  return [...receipts.values()].sort((a, b) => a.attempt - b.attempt);
}

async function verifiedObject(get: EtaBacktestReader['get'], key: string, hash: string, limit: number,
  matches: (manifest: Record<string, unknown>) => boolean): Promise<
    { skipped: Exclude<ObjectSkip, 'unknown-schedule'> } | { value: unknown; manifest: Record<string, unknown> }
  > {
  const bytes = await get(key + MANIFEST);
  if (!bytes) return { skipped: 'missing' };
  if (bytes.byteLength < 1 || bytes.byteLength > 4096) return { skipped: 'manifest-mismatch' };
  let manifest;
  try { manifest = object(decodeArchiveJson(bytes)); }
  catch { return { skipped: 'undecodable' }; }
  if (!manifest || !matches(manifest)) return { skipped: 'manifest-mismatch' };
  const size = manifest.rawBytes;
  if (manifest.v !== 1 || manifest.rawSHA256 !== hash || typeof size !== 'number'
    || !Number.isSafeInteger(size) || size < 1 || size > limit) return { skipped: 'manifest-mismatch' };

  const gzip = await get(key);
  if (!gzip) return { skipped: 'missing' };
  if (gzip.byteLength < 1 || gzip.byteLength > limit + 65_536 || gzip.byteLength !== manifest.gzipBytes) {
    return { skipped: 'manifest-mismatch' };
  }
  try {
    const compressed = new Uint8Array(gzip);
    if (await digest(compressed) !== manifest.gzipSHA256) return { skipped: 'manifest-mismatch' };
    const raw = await gunzipCapped(compressed.buffer, size, undefined, true);
    if (raw.byteLength !== size || await digest(raw) !== hash) return { skipped: 'manifest-mismatch' };
    return { value: decodeArchiveJson(raw), manifest };
  } catch (error) {
    return { skipped: error instanceof BodyTooLarge ? 'manifest-mismatch' : 'undecodable' };
  }
}

function scoreEvents(events: readonly ArrivalEvent[], routes: readonly string[], keyType: 'cell' | 'hour') {
  const byRoute = new Map(routes.map(route => [route, [] as ArrivalEvent[]]));
  for (const event of events) byRoute.get(event.key.route)!.push(event);
  const score = (group: readonly ArrivalEvent[]) => {
    const scores = backtest(delaySamples(group, keyType));
    return { scores, comparisons: clearlyBetter(scores) };
  };
  return {
    allRoutes: score(events),
    byRoute: Object.fromEntries([...byRoute].map(([route, group]) => [route, score(group)])),
  };
}

/** Replay an inclusive UTC date range. Each rejected batch is counted once, including batches with unusable schedules. */
export async function runEtaBacktest(reader: EtaBacktestReader, from: string, to: string, { readCap = DEFAULT_READ_CAP } = {}) {
  if (!realDate(from) || !realDate(to) || from > to) throw new Error('Use an inclusive UTC date range with --from and --to in YYYY-MM-DD order.');
  if (!Number.isSafeInteger(readCap) || readCap < 0) throw new Error('The read cap must be a nonnegative safe integer.');

  let reads = 0, daysRead = 0, objectsRead = 0, stopped: 'read-cap' | undefined;
  const objectsSkipped: Record<ObjectSkip, number> = { missing: 0, 'manifest-mismatch': 0, undecodable: 0, 'unknown-schedule': 0 };
  const events: ArrivalEvent[] = [];
  const eventsSkipped: Partial<Record<SkipReason, number>> = {};
  const contexts = new Map<string, Dataset | undefined>();
  let continuity: Continuity = {}, gps: GpsContinuity = {};

  const reserveRead = () => {
    if (reads >= readCap) throw READ_CAP;
    reads++;
  };
  const get = (key: string) => {
    reserveRead();
    objectsRead++;
    return reader.get(key);
  };
  const schedule = async (version: string, contextKey: string, pointer: unknown) => {
    if (!version || version.length > 256 || !contextKey.startsWith(version + ':')) return;
    const hash = contextKey.slice(version.length + 1);
    if (!/^[a-f0-9]{64}$/.test(hash)) return;
    const key = await scheduleArchiveKey(version, hash);
    if (pointer !== key + MANIFEST) return;
    if (contexts.has(contextKey)) return contexts.get(contextKey);

    const context = await verifiedObject(get, key, hash, MAX_CONTEXT_RAW,
      manifest => manifest.kind === 'schedule' && manifest.feedVersion === version);
    let dataset: Dataset | undefined;
    if ('value' in context) {
      try {
        const parsed = parseDataset(context.value);
        if (parsed.meta.feedVersion === version && !parsed.meta.demo && !parsed.meta.transcribed
          && parsed.meta.timezone === 'America/New_York') dataset = parsed;
      } catch { /* Invalid archived schedule. */ }
    }
    if (contexts.size >= 2) contexts.clear();
    contexts.set(contextKey, dataset);
    return dataset;
  };

  try {
    const end = Date.parse(to + 'T00:00:00Z');
    for (let at = Date.parse(from + 'T00:00:00Z'); at <= end; at += DAY_MS) {
      const day = utcDate(at), prefix = `v1/${day}/batches/`;
      // Every page is one storage list call, so each one counts against the read cap.
      const listing: (readonly [string, number])[] = [];
      let cursor: string | undefined;
      do {
        reserveRead();
        const page = await reader.list(prefix, cursor);
        listing.push(...page.objects);
        cursor = page.cursor;
      } while (cursor);
      daysRead++;
      for (const { key, attempt, hash, conflict } of batchReceipts(listing, prefix, day)) {
        if (conflict) { objectsSkipped['manifest-mismatch']++; continue; }
        const archive = await verifiedObject(get, key, hash, MAX_BATCH_BYTES,
          manifest => manifest.kind === 'batch' && manifest.attempt === attempt);
        if ('skipped' in archive) { objectsSkipped[archive.skipped]++; continue; }
        const batch = readBatch(archive.value, attempt);
        if (!batch) { objectsSkipped.undecodable++; continue; }
        if (batch.feedVersion !== archive.manifest.feedVersion) { objectsSkipped['manifest-mismatch']++; continue; }
        const dataset = await schedule(batch.feedVersion, batch.contextKey, archive.manifest.contextManifestKey);
        if (!dataset) { objectsSkipped['unknown-schedule']++; continue; }

        // deriveArrivals calls arrivalEvents against this exact archived schedule.
        const derived = deriveArrivals(dataset, batchSamples(batch), continuity, gps);
        continuity = derived.continuity;
        gps = derived.gps;
        for (const event of derived.events) events.push(event);
        for (const [reason, count] of Object.entries(derived.skipped) as [SkipReason, number][]) {
          eventsSkipped[reason] = (eventsSkipped[reason] ?? 0) + count;
        }
      }
    }
  } catch (error) {
    if (error !== READ_CAP) throw error;
    stopped = 'read-cap';
  }

  const bracketed = events.filter((event): event is ArrivalEvent & { windowSeconds: number } => event.windowSeconds !== undefined);
  // Tight means the whole bracket: the wait since the earlier fix plus the wait until the later one.
  const tight = bracketed.filter(event => event.windowSeconds + (event.lateSeconds ?? 0) <= TIGHT_WINDOW_SECONDS);
  const windows = bracketed.map(event => event.windowSeconds).sort((a, b) => a - b);
  const brackets = bracketed.map(event => event.windowSeconds + (event.lateSeconds ?? 0)).sort((a, b) => a - b);
  const routes = [...new Set(events.map(event => event.key.route))].sort();
  const scores = (keyType: 'cell' | 'hour') => ({
    all: scoreEvents(events, routes, keyType),
    bracketed: scoreEvents(bracketed, routes, keyType),
    tight: scoreEvents(tight, routes, keyType),
  });
  return {
    reads, daysRead, objectsRead, objectsSkipped, eventsCounted: events.length, eventsSkipped,
    windows: {
      share: events.length ? windows.length / events.length : null,
      tightShare: events.length ? tight.length / events.length : null,
      medianSeconds: windows.length ? quantile(windows, 0.5) : null,
      p90Seconds: windows.length ? quantile(windows, 0.9) : null,
      bracketMedianSeconds: brackets.length ? quantile(brackets, 0.5) : null,
      bracketP90Seconds: brackets.length ? quantile(brackets, 0.9) : null,
    },
    scores: { cell: scores('cell'), hour: scores('hour') },
    ...(stopped ? { stopped } : {}),
  };
}
