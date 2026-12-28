import { departureEvidence, departureKey, parseDepartureBatch, type DepartureBatch, type DepartureReport } from '../domain/liveDepartures';
import { clockSample, noteServerClock } from './appClock';
import { LIVE_ANSWERED_AT_HEADER } from '../domain/serverClock';
import { nyNowDepartureKey, nyNowLiveBatches, nyNowRestStops, nyNowServerStops, ROAD_BATCH_SIZE, ROAD_PHONE_TIMEOUT, ROAD_STOP_LIMIT, WALK_METERS,
  type Coordinates, type NyNowDeparture, type NyNowStop, type NyNowWindow, type RoadAnswer, type RoadStop, type RoadTime } from '../domain/nyNow';
import type { Drive } from '../domain/roads';
import { roadDrives } from './trainsHome';
import { onlyByCorrection } from '../domain/holidayCorrections';
import type { Dataset } from '../domain/types';
import { localYmd } from '../domain/time';

export const NY_HOME_KEY = 'dale.nynow.home';
export const NY_ROADS_KEY = 'dale.nynow.roads';
const HOME_AGE = 30 * 86_400_000;
const CLOCK_SKEW = 5 * 60_000;
const NEXT_DAY_LIVE = 4 * 60 * 60_000;
const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

type Store = Pick<Storage, 'getItem' | 'setItem'> | undefined;
const read = (store: Store, key: string): unknown => {
  try { return JSON.parse(store?.getItem(key) ?? 'null'); } catch { return undefined; }
};
/** Returns false when the phone would not keep the value. */
const save = (store: Store, key: string, value: unknown) => {
  if (!store) return false;
  try { store.setItem(key, JSON.stringify(value)); return true; } catch { return false; }
};
export function readNyHome(store: Store): Coordinates | undefined {
  const value = read(store, NY_HOME_KEY) as Coordinates | null | undefined;
  if (value && Number.isFinite(value.lat) && Math.abs(value.lat) <= 90 && Number.isFinite(value.lon) && Math.abs(value.lon) <= 180) {
    return { lat: value.lat, lon: value.lon };
  }
}
export const saveNyHome = (store: Store, home: Coordinates) => save(store, NY_HOME_KEY, { lat: home.lat, lon: home.lon });

function readRoadAnswer(value: unknown, stops: readonly RoadStop[]): RoadAnswer {
  const bad = () => new Error('road_times_bad_answer');
  if (!value || typeof value !== 'object') throw bad();
  const answer = value as RoadAnswer;
  if (answer.source !== 'FOSSGIS OSRM' || !isNumber(answer.askedAt) || answer.askedAt <= 0 || answer.askedAt > 8.64e15 || !Array.isArray(answer.stops)) throw bad();
  const ids = new Set(stops.map(s => s.id));
  for (const stop of answer.stops) {
    if (!stop || !ids.delete(stop.id) || !Number.isSafeInteger(stop.driveMin) || stop.driveMin < 0
      || !isNumber(stop.driveMeters) || !isNumber(stop.driveMiles)
      || (stop.walkMin !== null && (!Number.isSafeInteger(stop.walkMin) || stop.walkMin < 0))) throw bad();
  }
  return { askedAt: answer.askedAt, source: answer.source,
    stops: answer.stops.map(({ id, driveMin, driveMeters, driveMiles, walkMin }) => ({ id, driveMin, driveMeters, driveMiles, walkMin })) };
}

/** `mapDate` is the date of Dale's own road map, when the drives come from it. `limited` when some nearby stops were never asked about. */
export type RoadResult = { state: 'complete' | 'partial' | 'saved' | 'unavailable'; answer?: Pick<RoadAnswer, 'askedAt' | 'stops'>; outage?: boolean; limited?: boolean; mapDate?: string };
type RoadInput = { api?: string; origin: Coordinates; stops: readonly RoadStop[]; home: boolean; store: Store; signal: AbortSignal; now: number };
/** `walk: false` leaves the walks out, which is several seconds faster. Never with `home`: the copy saved for it must hold them. */
type RoadQuestion = RoadInput & ({ walk?: undefined } | { walk: false; home: false });

// Keyed by both ends of every drive, so a stop that moves under the same ID asks again.
export const nyRoadKey = (origin: Coordinates, stops: readonly RoadStop[]) =>
  JSON.stringify([origin.lat, origin.lon, stops.map(s => [s.id, s.lat, s.lon]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))]);

export async function loadNyRoads({ api, origin, stops, walk, home, store, signal, now }: RoadQuestion, fetchImpl: typeof fetch = fetch): Promise<RoadResult> {
  const key = nyRoadKey(origin, stops);
  let stored: RoadAnswer | undefined;
  if (home) {
    const value = read(store, NY_ROADS_KEY) as { key?: string; answer?: unknown } | null;
    if (value?.key === key) {
      try { stored = readRoadAnswer(value.answer, stops); } catch { /* Ignore a corrupt saved copy. */ }
    }
  }
  signal.throwIfAborted();
  // The answer carries the Worker's clock; allow a phone clock a few minutes behind it.
  if (stored && stored.askedAt <= now + CLOCK_SKEW && now - stored.askedAt <= HOME_AGE) return { state: 'saved', answer: stored };
  let answer: RoadAnswer | undefined;
  try {
    for (let index = 0; index < stops.length; index += ROAD_BATCH_SIZE) {
      if (!api) throw new Error('road_times_unconfigured');
      const batch = stops.slice(index, index + ROAD_BATCH_SIZE).map(({ id, lat, lon }) => ({ id, lat, lon }));
      const body = JSON.stringify({ origin: { lat: origin.lat, lon: origin.lon }, stops: batch, ...(walk === false && { walk }) });
      if (new TextEncoder().encode(body).byteLength > 8192) throw new Error('road_times_size');
      const batchSignal = AbortSignal.any([signal, AbortSignal.timeout(ROAD_PHONE_TIMEOUT)]);
      const response = await fetchImpl(new URL('/v1/road-times', api), {
        method: 'POST', body, headers: { 'content-type': 'application/json' }, signal: batchSignal,
        cache: 'no-store', credentials: 'omit', redirect: 'error',
      });
      if (!response.ok) throw new Error('road_times_failed');
      const data = readRoadAnswer(await response.json(), batch);
      batchSignal.throwIfAborted();
      if (!answer) answer = { ...data, stops: [] };
      answer.stops.push(...data.stops);
    }
  } catch {
    signal.throwIfAborted();
    // A complete saved Home copy beats part of a fresh answer.
    if (stored) return { state: 'saved', answer: stored, outage: true };
    return answer ? { state: 'partial', answer } : { state: 'unavailable' };
  }
  if (home && answer) save(store, NY_ROADS_KEY, { key, answer });
  return { state: 'complete', answer };
}

/** The road map is 600 KB; on a signal too weak to bring it in this long, the server is asked instead. */
const PHONE_MAP_WAIT = 5_000;
type PhoneDrives = { drives: readonly (Drive | undefined)[]; mapDate: string };

const phoneDrives = (origin: Coordinates, stops: readonly RoadStop[], signal: AbortSignal) => new Promise<PhoneDrives | undefined>(resolve => {
  const finish = (found?: PhoneDrives) => { clearTimeout(timer); signal.removeEventListener('abort', give); stop(); resolve(found); };
  const give = () => finish();
  const timer = setTimeout(give, PHONE_MAP_WAIT);
  signal.addEventListener('abort', give);
  let stop = () => {};
  stop = roadDrives([{ from: origin, stops }], (found, mapDate) => finish(mapDate && found?.[0]?.some(Boolean) ? { drives: found[0], mapDate } : undefined));
});

/**
 * Drives come at once from Dale's own road map on the phone and go to `first`. The server is then asked only for walks to the
 * closest stops, and for stops the map cannot drive to. Without the map the server answers for the closest stops only.
 */
export async function loadNyRoadTimes(input: RoadInput & { stops: readonly NyNowStop[] }, first: (road: RoadResult) => void,
  onPhone = phoneDrives, onServer: (input: RoadInput) => Promise<RoadResult> = loadNyRoads): Promise<RoadResult> {
  const { origin, signal, now } = input, stops: readonly NyNowStop[] = input.stops;
  const phone = stops.length ? await onPhone(origin, stops, signal) : undefined;
  signal.throwIfAborted();
  if (!phone) {
    const asked = nyNowServerStops(stops), road = await onServer({ ...input, stops: asked });
    return asked.length < stops.length ? { ...road, limited: true } : road;
  }
  const times = new Map<string, RoadTime>(stops.flatMap(({ id }, i) => {
    const drive = phone.drives[i];
    return drive ? [[id, { id, driveMin: Math.ceil(drive.seconds / 60), driveMeters: drive.metres,
      driveMiles: Math.round(drive.metres / 1609.344 * 10) / 10, walkMin: null }] as const] : [];
  }));
  const unreached = stops.filter(({ id }) => !times.has(id)), limited = unreached.length > ROAD_STOP_LIMIT;
  const answer = (): RoadResult => ({ state: 'complete', mapDate: phone.mapDate, ...(limited && { limited }), answer: { askedAt: now, stops: [...times.values()] } });
  const ask = [...nyNowServerStops(unreached), ...stops.filter(({ id }) => times.has(id) && times.get(id)!.driveMeters <= WALK_METERS)].slice(0, ROAD_STOP_LIMIT);
  if (!ask.length) return answer();
  first(answer());
  const server = await onServer({ ...input, stops: ask });
  for (const time of server.answer?.stops ?? []) times.set(time.id, { ...times.get(time.id) ?? time, walkMin: time.walkMin });
  // Saved times keep their date on screen. Their outage warning is left out: it says no road times are to be had, and the drives are.
  if (server.state === 'saved' && server.answer) return { ...answer(), state: 'saved', answer: { askedAt: server.answer.askedAt, stops: [...times.values()] } };
  const missed = server.state === 'unavailable' || server.state === 'partial';
  return { ...answer(), ...(missed && unreached.some(({ id }) => !times.has(id)) && { state: 'partial' }) };
}

export type LiveRun = {
  answers: Map<string, { batch: DepartureBatch; item: DepartureReport }>;
  failedTrips: Set<string>;
};

export async function loadNyLive(ds: Dataset, candidates: readonly NyNowDeparture[], api: string, now: () => number,
  signal: AbortSignal, fetchImpl: typeof fetch = fetch): Promise<LiveRun> {
  // Ask only for buses that can have live data now: today's service or earlier, plus a next-day trip
  // that leaves within the next 4 hours (after-midnight buses, and the spring-forward eve, where a
  // next-day trip timed before 01:00 leaves before midnight). Buses on a later day stay scheduled.
  const at = now(), serviceDate = localYmd(at, ds.meta.timezone);
  const batches = nyNowLiveBatches(candidates.filter(c => (c.dep.serviceDate <= serviceDate || c.dep.departs - at <= NEXT_DAY_LIVE)
    && !onlyByCorrection(ds, c.dep.tripId, c.dep.serviceDate)));
  const answers: LiveRun['answers'] = new Map();
  const failedTrips = new Set<string>();
  for (const rows of batches) {
    signal.throwIfAborted();
    try {
      const queries = rows.map(row => row.query);
      const url = new URL('/v1/departures', api);
      url.searchParams.set('q', JSON.stringify(queries));
      const batchSignal = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
      const sentAt = clockSample();
      const response = await fetchImpl(url, { signal: batchSignal, cache: 'no-store', credentials: 'omit', redirect: 'error' });
      if (!response.ok) throw new Error('live_departures_failed');
      noteServerClock(response.headers.get(LIVE_ANSWERED_AT_HEADER), sentAt); // before the body, so a slow body is not a slow phone clock
      const payload: unknown = await response.json();
      const batch = parseDepartureBatch(payload, ds, queries, now()); // the corrected time once the body has arrived
      batchSignal.throwIfAborted();
      for (const item of batch.items) answers.set(departureKey(item.query), { batch, item });
    } catch {
      signal.throwIfAborted();
      for (const row of rows) failedTrips.add(row.dep.tripInstanceId);
    }
  }
  return { answers, failedTrips };
}

/** `all` stops of the buses in `window`, and the `first` ones to ask about. */
export type LiveStops = { first: readonly NyNowDeparture[]; all: readonly NyNowDeparture[]; window: NyNowWindow; roads?: ReadonlyMap<string, RoadTime> };

/** Asks about each bus's first stops, then in the same run about the others of a bus those answers give no way to catch. */
export async function loadNyLiveStops(ds: Dataset, { first, all, window, roads }: LiveStops, api: string, now: () => number,
  signal: AbortSignal, fetchImpl: typeof fetch = fetch): Promise<LiveRun & { asked: ReadonlySet<string> }> {
  const run = await loadNyLive(ds, first, api, now, signal, fetchImpl), at = now();
  const rest = nyNowRestStops(all, first, window, roads, row => nyLiveEvidence(run, row, at), run.failedTrips);
  const more = await loadNyLive(ds, rest, api, now, signal, fetchImpl);
  return { answers: new Map([...run.answers, ...more.answers]), failedTrips: new Set([...run.failedTrips, ...more.failedTrips]),
    asked: new Set([...first, ...rest].map(nyNowDepartureKey)) };
}

export const nyLiveEvidence = (run: LiveRun | undefined, candidate: NyNowDeparture, now: number) => {
  const answer = run?.answers.get(nyNowDepartureKey(candidate));
  return answer && departureEvidence(answer.batch, answer.item, now);
};

/** One run at a time. Replacing the search invalidates its answers even if transport ignores abort. */
export function nyNowRuns() {
  let generation = 0;
  let controller: AbortController | undefined;
  return {
    cancel() {
      generation++;
      controller?.abort();
      controller = undefined;
    },
    async run<T>(load: (signal: AbortSignal) => Promise<T>, accept: (value: T) => void) {
      if (controller) return;
      const current = ++generation;
      controller = new AbortController();
      const signal = controller.signal;
      try {
        const result = await load(signal);
        if (current === generation && !signal.aborted) accept(result);
      } catch (cause) {
        if (!signal.aborted && current === generation) throw cause;
      } finally {
        if (current === generation) controller = undefined;
      }
    },
  };
}
