import { deriveArrivals, type ArrivalEvent, type Continuity, type GpsContinuity, type SkipReason } from '../src/domain/arrivalConfidence';
import { parseDataset } from '../src/domain/dataset';
import { byId } from '../src/domain/datasetIndex';
import { readPredictionRows } from '../src/domain/earlierBuses';
import { backtest, clearlyBetter, compareEstimate, delaySamples, NJT_HORIZONS, quantile, realDate, scoreNjtEstimates,
  type EstimateOutcome, type ObservedArrival } from '../src/domain/etaBacktest';
import { GPS_BRACKET_MS } from '../src/domain/gpsArrivals';
import { LIVE_MAX_AGE_MS, type LivePrediction } from '../src/domain/liveBus';
import { isServiceActive, tripTimeAt } from '../src/domain/schedule';
import { localYmd, validServiceDate } from '../src/domain/time';
import type { Dataset } from '../src/domain/types';
import { sha256BytesHex as digest } from '../worker/archive-digest';
import { batchSamples } from '../worker/arrival-confidence';
import { BodyTooLarge, gunzipCapped } from '../worker/bounded-body';
import { MAX_BATCH_BYTES } from '../worker/history-journal';
import { integer, object, readBatch, utcDate } from '../worker/transit-trouble-reducer';

export interface EtaBacktestReader {
  /** One page of at most 1,000 keys; `cursor` asks for the next page, and a returned `cursor` means there is one. */
  list(prefix: string, cursor?: string): Promise<{ objects: readonly (readonly [key: string, size: number])[]; cursor?: string }>;
  get(key: string): Promise<Uint8Array | undefined>;
}

export const MONTHLY_READ_CAP = 500_000;
const READ_CAP = Symbol('read-cap');
const DAY_MS = 86_400_000;
const MANIFEST = '.manifest.json';
const RECEIPT_KEY = /^(\d{13})-([a-f0-9]{64})\.json\.gz(?:\.manifest\.json)?$/;
const MAX_CONTEXT_RAW = 16_000_000;
const TIGHT_WINDOW_MS = 60_000;
// A service date is scored only when the folders read also cover 3 hours after its last scheduled stop, for late buses.
const LATE_ROOM_MS = 3 * 3600_000;
const MULTIPLE_VEHICLES = Symbol('multiple-vehicles');
type ObjectSkip = 'missing' | 'manifest-mismatch' | 'undecodable' | 'unknown-schedule';
interface Receipt { key: string; attempt: number; hash: string; conflict: boolean }
interface ServiceSpan { from: number; to: number; contexts: Set<string> }

type Estimate = Pick<LivePrediction, 'at' | 'kind'>;
interface OpenStop { kept: Map<number, Estimate>; latest?: number; frozen?: boolean }
interface EstimatePass { route: string; how: ArrivalEvent['how']; outcomes: EstimateOutcome[] }
interface EstimateTrip { stops: Map<string, OpenStop | null>; passes: EstimatePass[]; cancelledAt?: number }
type EstimateAction = { at: number; id: string } & (
  { update: Record<string, unknown>; stopIds: readonly string[]; omitted: boolean; receivedAt: number }
  | { stopKey: string; event: ArrivalEvent; observation: ObservedArrival; scheduledAt: number }
  | { stopKey: string });

const estimateStopKey = (index: number, stopId: string) => JSON.stringify([index, stopId]);

function invalidateEstimate(trip: EstimateTrip, key: string) {
  const stop = trip.stops.get(key);
  if (stop?.frozen) {
    stop.kept.clear();
    delete stop.latest;
  } else if (stop) trip.stops.delete(key);
}

class EstimateReplay {
  private readonly days = new Map<string, { pending: EstimateAction[]; trips: Map<string, EstimateTrip> }>();
  private readonly completed = new Map<string, EstimatePass[]>();
  private readonly multiVehicleTrips = new Map<string, number>();
  private malformedRows = 0;
  private omittedBatches = 0;

  private queue(date: string, action: EstimateAction) {
    if (!this.days.has(date)) this.days.set(date, { pending: [], trips: new Map() });
    this.days.get(date)!.pending.push(action);
  }

  noteOmission() { this.omittedBatches++; }

  updates(raw: unknown, omitted: boolean, dataset: Dataset, receivedAt: number, oldest: string) {
    if (!Array.isArray(raw)) return;
    const { trips, patterns } = byId(dataset);
    for (const item of raw) {
      const update = object(item), id = update?.tripInstanceId, observedAt = update?.observedAt;
      if (!update || typeof id !== 'string' || id.length > 256) continue;
      const split = id.lastIndexOf('@'), date = id.slice(split + 1);
      if (split < 1 || !validServiceDate(date) || date < oldest) continue;
      const trip = trips.get(id.slice(0, split)), pattern = trip && patterns.get(trip.patternId);
      if (!pattern) continue;
      // Invalid update clocks still need their malformed prediction rows counted.
      this.queue(date, { at: integer(observedAt) && observedAt > 0 && observedAt <= receivedAt ? observedAt : receivedAt,
        id, update, stopIds: pattern.stopIds, omitted, receivedAt });
    }
  }

  pass(event: ArrivalEvent, observation: ObservedArrival, scheduledAt: number, oldest: string) {
    if (event.serviceDate < oldest) return;
    const id = observation.tripInstanceId, stopKey = estimateStopKey(observation.stopIndex, observation.stopId);
    if (observation.notBefore !== undefined && observation.notBefore < event.arrivedAt) {
      this.queue(event.serviceDate, { at: observation.notBefore, id, stopKey });
    }
    this.queue(event.serviceDate, { at: event.arrivedAt, id, stopKey, event, observation, scheduledAt });
  }

  private foldUpdate(trip: EstimateTrip, { at, update, stopIds, omitted, receivedAt }: Extract<EstimateAction, { update: unknown }>) {
    const skips = new Set(Array.isArray(update.skippedStops) ? update.skippedStops : []);
    const validClock = integer(update.observedAt) && update.observedAt > 0 && update.observedAt <= receivedAt;
    if (validClock && update.cancelled === true) {
      for (const key of trip.stops.keys()) invalidateEstimate(trip, key);
      trip.cancelledAt = at;
    }
    if (validClock) for (const index of skips) {
      if (integer(index) && stopIds[index] !== undefined) invalidateEstimate(trip, estimateStopKey(index, stopIds[index]));
    }
    if (omitted) return;
    const invalid = () => { this.malformedRows++; };
    if (!('predictionRows' in update) && 'predictions' in update && !Array.isArray(update.predictions)) invalid();
    const rows: Iterable<unknown> = 'predictionRows' in update ? readPredictionRows(update.predictionRows, at, invalid)
      : Array.isArray(update.predictions) ? update.predictions : [];
    const preferred = new Map<number, Estimate>();
    for (const row of rows) {
      const prediction = object(row), index = prediction?.stopIndex, time = prediction?.at, kind = prediction?.kind;
      if (!validClock || prediction?.observedAt !== update.observedAt || !integer(index) || stopIds[index] === undefined
        || !integer(time) || time <= 0 || (kind !== 'arrival' && kind !== 'departure')) { invalid(); continue; }
      if (trip.cancelledAt === at || skips.has(index)) continue;
      const prior = preferred.get(index);
      if (!prior || (kind === 'arrival' && prior.kind === 'departure')) preferred.set(index, { at: time, kind });
    }
    for (const [index, estimate] of preferred) {
      const key = estimateStopKey(index, stopIds[index]!), state = trip.stops.get(key);
      if (state === null || state?.frozen) continue;
      const remaining = (estimate.at - at) / 60_000;
      const stop = state ?? { kept: new Map<number, Estimate>(), latest: remaining };
      stop.latest = remaining;
      const horizon = Math.ceil(remaining);
      if (NJT_HORIZONS.some(n => n === horizon) && !stop.kept.has(horizon)) stop.kept.set(horizon, estimate);
      trip.stops.set(key, stop);
    }
  }

  private flush(day: { pending: EstimateAction[]; trips: Map<string, EstimateTrip> }, before: number, continuity: Continuity = {}) {
    const ready: EstimateAction[] = [], pending: EstimateAction[] = [];
    // Each trip waits only for its own earlier stop call, so one quiet bus never holds back the rest of the state.
    for (const action of day.pending) (action.at < Math.min(before, continuity[action.id]?.[0] ?? Infinity) ? ready : pending).push(action);
    day.pending = pending;
    // Cutoffs and passes precede updates at the same time. During a GPS bracket a
    // cancellation can still withdraw a kept estimate, but no new estimate qualifies.
    ready.sort((a, b) => a.at - b.at || Number('update' in a) - Number('update' in b));
    for (const action of ready) {
      const trip: EstimateTrip = day.trips.get(action.id) ?? { stops: new Map(), passes: [] };
      day.trips.set(action.id, trip);
      if ('update' in action) { this.foldUpdate(trip, action); continue; }
      const stop = trip.stops.get(action.stopKey);
      if (!('event' in action)) {
        if (stop !== null) trip.stops.set(action.stopKey, { ...stop, kept: stop?.kept ?? new Map(), frozen: true });
        continue;
      }
      const { event, observation, scheduledAt } = action;
      const outcomes = NJT_HORIZONS.map((horizon): EstimateOutcome => {
        const estimate = stop?.kept.get(horizon);
        if (estimate) return compareEstimate(event, estimate, scheduledAt, observation.notBefore, observation.notAfter);
        return stop?.latest === undefined ? 'none' : stop.latest > horizon ? 'passed-first' : 'skipped-over';
      });
      trip.passes.push({ route: event.key.route, how: event.how, outcomes });
      trip.stops.set(action.stopKey, null);
    }
  }

  advance(attempt: number, continuity: Continuity) {
    // Archived observations can precede the poll by up to LIVE_MAX_AGE_MS; a later fix can reveal a
    // pass whose cutoff is another GPS_BRACKET_MS earlier. Hold only this short input window,
    // plus the same trip's earlier explicit stop-call bound still carried by deriveArrivals.
    const before = attempt - LIVE_MAX_AGE_MS - GPS_BRACKET_MS;
    for (const day of this.days.values()) this.flush(day, before, continuity);
  }

  closeDates(oldest: string, vehicles: ReadonlyMap<string, ReadonlyMap<string, string | typeof MULTIPLE_VEHICLES>>) {
    for (const [date, buses] of vehicles) {
      if (date < oldest) this.multiVehicleTrips.set(date, [...buses.values()].filter(vehicle => vehicle === MULTIPLE_VEHICLES).length);
    }
    for (const [date, day] of this.days) {
      if (date >= oldest) continue;
      this.flush(day, Infinity);
      const passes: EstimatePass[] = [];
      for (const [id, trip] of day.trips) {
        if (vehicles.get(date)?.get(id) !== MULTIPLE_VEHICLES) for (const pass of trip.passes) passes.push(pass);
      }
      if (passes.length) this.completed.set(date, passes);
      this.days.delete(date);
    }
  }

  report(covered: ReadonlySet<string>, routes: readonly string[]) {
    const passes = [...this.completed].flatMap(([date, list]) => covered.has(date) ? list : []);
    const multiVehicleTripsExcluded = [...this.multiVehicleTrips].reduce((sum, [date, count]) => sum + (covered.has(date) ? count : 0), 0);
    const score = (list: readonly EstimatePass[]) => Object.fromEntries(NJT_HORIZONS.map((n, i) => [n, scoreNjtEstimates(list.map(p => p.outcomes[i]!))]));
    const group = (list: readonly EstimatePass[]) => {
      const byRoute = new Map(routes.map(route => [route, [] as EstimatePass[]]));
      for (const pass of list) byRoute.get(pass.route)!.push(pass);
      return { allRoutes: score(list), byRoute: Object.fromEntries([...byRoute].map(([route, group]) => [route, score(group)])) };
    };
    return { malformedRows: this.malformedRows, omittedBatches: this.omittedBatches, multiVehicleTripsExcluded,
      betweenFixes: group(passes.filter(pass => pass.how === 'between-fixes')),
      atStop: group(passes.filter(pass => pass.how === 'at-stop')),
      // Neither: a pass from NJ Transit's own stop call, so the three groups add up to `all`.
      stopCall: group(passes.filter(pass => pass.how !== 'between-fixes' && pass.how !== 'at-stop')), all: group(passes) };
  }
}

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

function extendServiceSpan(span: ServiceSpan, dataset: Dataset, date: string, contextKey: string) {
  if (span.contexts.has(contextKey)) return;
  span.contexts.add(contextKey);
  const active = new Set(Object.keys(dataset.calendars).filter(id => isServiceActive(dataset.calendars[id], date)));
  // GTFS times for this date share an origin, including on days when clocks change.
  // Find the endpoint trips in schedule seconds before converting their endpoints to UTC.
  let first: Dataset['trips'][number] | undefined, last: Dataset['trips'][number] | undefined;
  for (const trip of dataset.trips) {
    if (!active.has(trip.serviceId) || !trip.times.length) continue;
    if (!first || trip.times[0]! < first.times[0]!) first = trip;
    if (!last || trip.times.at(-1)! > last.times.at(-1)!) last = trip;
  }
  if (first && last) {
    span.from = Math.min(span.from, tripTimeAt(dataset, first, date, 0));
    span.to = Math.max(span.to, tripTimeAt(dataset, last, date, last.times.length - 1));
  }
}

function scoreEvents(events: readonly ArrivalEvent[], routes: readonly string[], keyType: 'cell' | 'hour',
  scoredDates: ReadonlySet<string>, againstArrival = false) {
  const byRoute = new Map(routes.map(route => [route, [] as ArrivalEvent[]]));
  for (const event of events) byRoute.get(event.key.route)!.push(event);
  const score = (group: readonly ArrivalEvent[]) => {
    const scores = backtest(delaySamples(group, keyType, againstArrival), scoredDates);
    return { scores, comparisons: clearlyBetter(scores) };
  };
  return {
    allRoutes: score(events),
    byRoute: Object.fromEntries([...byRoute].map(([route, group]) => [route, score(group)])),
  };
}

/** Replay an inclusive UTC date range. Each rejected batch is counted once, including batches with unusable schedules. */
export async function runEtaBacktest(reader: EtaBacktestReader, from: string, to: string, { readCap = MONTHLY_READ_CAP } = {}) {
  if (!realDate(from) || !realDate(to) || from > to) throw new Error('Use an inclusive UTC date range with --from and --to in YYYY-MM-DD order.');
  if (!Number.isSafeInteger(readCap) || readCap < 0) throw new Error('The read cap must be a nonnegative safe integer.');

  let reads = 0, daysRead = 0, objectsRead = 0, stopped: 'read-cap' | undefined;
  let lastFullFolder: string | null = null, fullThrough = -Infinity;
  const start = Date.parse(from + 'T00:00:00Z');
  const objectsSkipped: Record<ObjectSkip, number> = { missing: 0, 'manifest-mismatch': 0, undecodable: 0, 'unknown-schedule': 0 };
  const events: ArrivalEvent[] = [];
  const eventsSkipped: Partial<Record<SkipReason, number>> = {};
  const contexts = new Map<string, Dataset | undefined>();
  const serviceSpans = new Map<string, ServiceSpan>();
  const vehicles = new Map<string, Map<string, string | typeof MULTIPLE_VEHICLES>>();
  const estimates = new EstimateReplay();
  const passed = new Map<string, Set<string>>();
  let trips = 0, ofTrips = 0;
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
    for (let at = start; at <= end; at += DAY_MS) {
      const day = utcDate(at), prefix = `v1/${day}/batches/`;
      // Keep both later UTC folders: a 47-hour Eastern trip can run into the second one.
      const oldest = utcDate(at - 2 * DAY_MS).replaceAll('-', '');
      estimates.closeDates(oldest, vehicles);
      for (const date of vehicles.keys()) if (date < oldest) vehicles.delete(date);
      for (const date of passed.keys()) if (date < oldest) passed.delete(date);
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
        // Load the schedule first: a batch skipped for its schedule, or stopped by the read cap
        // while loading it, must not count toward omitted predictions or trips with more than one vehicle.
        const dataset = await schedule(batch.feedVersion, batch.contextKey, archive.manifest.contextManifestKey);
        if (!dataset) { objectsSkipped['unknown-schedule']++; continue; }
        if (batch.omissionReason === 'predictions-payload-limit') estimates.noteOmission();
        const serviceDates = new Set<string>();
        // batchSamples keeps only a short tag of each bus. Inspect the verified observations
        // here and retain only the first ID per trip until a different one is seen.
        for (const record of batch.records) {
          const observation = object(object(record)?.observation);
          const id = observation?.tripInstanceId, observedAt = observation?.observedAt;
          if (typeof id !== 'string' || id.length > 256 || typeof observedAt !== 'number'
            || !Number.isSafeInteger(observedAt) || observedAt <= 0) continue;
          const split = id.lastIndexOf('@'), date = id.slice(split + 1);
          if (split < 1 || !validServiceDate(date)) continue;
          serviceDates.add(date);
          if (date < oldest) continue;
          const byTrip = vehicles.get(date) ?? new Map<string, string | typeof MULTIPLE_VEHICLES>();
          vehicles.set(date, byTrip);
          const vehicle = typeof observation?.vehicleId === 'string' ? observation.vehicleId : '';
          const first = byTrip.get(id);
          if (first === undefined) { ofTrips++; byTrip.set(id, vehicle); }
          else if (first === '' && vehicle) byTrip.set(id, vehicle);
          else if (first !== MULTIPLE_VEHICLES && vehicle && first !== vehicle) {
            trips++;
            byTrip.set(id, MULTIPLE_VEHICLES);
          }
        }
        serviceDates.add(localYmd(attempt, dataset.meta.timezone));
        for (const date of serviceDates) {
          const span = serviceSpans.get(date) ?? { from: Infinity, to: -Infinity, contexts: new Set<string>() };
          extendServiceSpan(span, dataset, date, batch.contextKey);
          serviceSpans.set(date, span);
        }

        // deriveArrivals calls arrivalEvents against this exact archived schedule.
        estimates.updates(object(archive.value)?.tripChanges, batch.omissionReason === 'predictions-payload-limit', dataset, batch.receivedAt, oldest);
        // A second bus on the trip can reach a stop later. As in the live history, only the first one counts.
        const repeats = new Set<ArrivalEvent>();
        const derived = deriveArrivals(dataset, batchSamples(batch), continuity, gps, (event, observation, scheduledAt) => {
          const seen = passed.get(event.serviceDate) ?? new Set<string>(), key = `${observation.tripInstanceId}\u0000${observation.stopIndex}`;
          passed.set(event.serviceDate, seen);
          if (seen.has(key)) { repeats.add(event); return; }
          seen.add(key);
          estimates.pass(event, observation, scheduledAt, oldest);
        });
        continuity = derived.continuity;
        gps = derived.gps;
        estimates.advance(attempt, continuity);
        for (const event of derived.events) if (!repeats.has(event)) events.push(event);
        for (const [reason, count] of Object.entries(derived.skipped) as [SkipReason, number][]) {
          eventsSkipped[reason] = (eventsSkipped[reason] ?? 0) + count;
        }
      }
      lastFullFolder = day;
      fullThrough = at + DAY_MS;
    }
  } catch (error) {
    if (error !== READ_CAP) throw error;
    stopped = 'read-cap';
  }
  estimates.closeDates('99999999', vehicles);

  const bracketed = events.filter((event): event is ArrivalEvent & { windowSeconds: number } => event.windowSeconds !== undefined);
  const tight = bracketed.filter(({ bracketMs }) => bracketMs !== undefined && bracketMs <= TIGHT_WINDOW_MS);
  const windows = bracketed.map(event => event.windowSeconds).sort((a, b) => a - b);
  const brackets = bracketed.flatMap(event => event.lateSeconds === undefined ? [] : [event.windowSeconds + event.lateSeconds]).sort((a, b) => a - b);
  const routes = [...new Set(events.map(event => event.key.route))].sort();
  const covered = new Set([...serviceSpans].filter(([, span]) => span.from <= span.to && span.from >= start && span.to + LATE_ROOM_MS < fullThrough)
    .map(([date]) => date));
  const scored = [...covered].sort().map(date => date.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3'));
  const scoredDates = new Set(scored);
  const passesHistoryOnly = events.filter(event => !covered.has(event.serviceDate)).length;
  const differences = events.flatMap(({ arrivalDiffSeconds }) => arrivalDiffSeconds === undefined ? [] : [arrivalDiffSeconds]).sort((a, b) => a - b);
  const arrivalShare = events.length ? differences.length / events.length : null;
  const vehicleShare = ofTrips ? trips / ofTrips : null;
  const scores = (keyType: 'cell' | 'hour') => {
    const score = (group: readonly ArrivalEvent[], againstArrival = false) => scoreEvents(group, routes, keyType, scoredDates, againstArrival);
    const split = (group: readonly ArrivalEvent[]) => ({
      ...score(group),
      atStop: score(group.filter(event => event.how === 'at-stop')),
      betweenFixes: score(group.filter(event => event.how === 'between-fixes')),
    });
    return {
      all: split(events),
      bracketed: split(bracketed),
      tight: split(tight),
      ...(arrivalShare !== null && arrivalShare > 0.01 ? { againstArrival: score(events, true) } : {}),
    };
  };
  return {
    reads, daysRead, objectsRead, objectsSkipped, eventsCounted: events.length, eventsSkipped,
    multiVehicleTrips: { trips, ofTrips, share: vehicleShare },
    ...(vehicleShare !== null && vehicleShare > 0.01 ? { claimBlocked: 'multi-vehicle' as const } : {}),
    arrivalTarget: { differing: differences.length, share: arrivalShare, medianDiffSeconds: differences.length ? quantile(differences, 0.5) : null },
    scoredServiceDates: { first: scored[0] ?? null, last: scored.at(-1) ?? null, count: scored.length },
    passesHistoryOnly,
    windows: {
      share: events.length ? windows.length / events.length : null,
      tightShare: events.length ? tight.length / events.length : null,
      medianSeconds: windows.length ? quantile(windows, 0.5) : null,
      p90Seconds: windows.length ? quantile(windows, 0.9) : null,
      bracketMedianSeconds: brackets.length ? quantile(brackets, 0.5) : null,
      bracketP90Seconds: brackets.length ? quantile(brackets, 0.9) : null,
    },
    scores: { cell: scores('cell'), hour: scores('hour') },
    ...(stopped ? { stopped, lastFullFolder } : {}),
    njtEstimates: estimates.report(covered, routes),
  };
}
