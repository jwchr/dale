import { railLineByCode } from './railLines';
import { validServiceDate } from './time';

export const LIVE_TRAINS_PATH = '/v1/trains';
export const LIVE_TRAINS_SOURCE = 'NJ Transit rail GTFS-RT';
export const LIVE_TRAINS_CACHE = 'public, max-age=15';
export const LIVE_TRAINS_MAX_AGE_MS = 300_000;
export const LIVE_TRAINS_FUTURE_MS = 60_000;
export const LIVE_TRAINS_MAX_BYTES = 60_000;
export const LIVE_TRAINS_MAX = 400;
export const LIVE_TRAIN_MAX_STOPS = 40;

export type LiveTrainStop = readonly [
  stopId: string | null, seconds: number | null, delay: number | null, track?: string | null, skipped?: true,
];
export type LiveTrain = { n: string; d: string; l: string; x?: true; s: readonly LiveTrainStop[] };
export type LiveTrainReading = {
  v: 1; source: typeof LIVE_TRAINS_SOURCE; receivedAt: number; feedAt: number; state: 'live';
  trains: readonly LiveTrain[]; omitted?: number;
};
export type LiveTrainPacket = LiveTrainReading | {
  v: 1; source: typeof LIVE_TRAINS_SOURCE; receivedAt: number | null; feedAt: number | null; state: 'unavailable';
  trains: readonly [];
};

export function trainNumber(value: unknown): string | undefined {
  if (typeof value === 'string' && /^\d{1,5}$/.test(value)) return String(Number(value));
}
export const liveTrainKey = (number: string, date: string) => number + ':' + date;
export const validTrainStopId = (id: unknown): id is string => typeof id === 'string' && /^[0-9A-Za-z_-]{1,32}$/.test(id);
export const trainTrack = (text: unknown): string | undefined =>
  typeof text === 'string' ? /^Track:([a-zA-Z0-9]{1,4})$/.exec(text)?.[1] : undefined;
export const validTrainDelay = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= -2147483648 && value <= 2147483647;
export const validTrainTimestamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 8.64e15;
export const freshTrainReading = ({ feedAt, receivedAt }: Pick<LiveTrainReading, 'feedAt' | 'receivedAt'>, now: number) =>
  now - Math.min(feedAt, receivedAt) <= LIVE_TRAINS_MAX_AGE_MS && Math.max(feedAt, receivedAt) - now <= LIVE_TRAINS_FUTURE_MS;

export function unavailableTrains(last?: LiveTrainReading): Extract<LiveTrainPacket, { state: 'unavailable' }> {
  return { v: 1, source: LIVE_TRAINS_SOURCE, receivedAt: last?.receivedAt ?? null, feedAt: last?.feedAt ?? null,
    state: 'unavailable', trains: [] };
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const only = (value: Record<string, unknown>, fields: readonly string[]) =>
  Object.keys(value).every(key => fields.includes(key));

function validStop(stop: unknown, feedAt: number): stop is LiveTrainStop {
  if (!Array.isArray(stop) || stop.length < 3 || stop.length > 5) return false;
  const [id, seconds, delay, track, skipped] = stop;
  if (id !== null && !validTrainStopId(id)) return false;
  if (stop.length === 5) return skipped === true && seconds === null && delay === null && track === null;
  if (id === null) return stop.length === 3 && seconds === null && delay === null;
  if (stop.length === 4 && (typeof track !== 'string' || !/^[a-zA-Z0-9]{1,4}$/.test(track))) return false;
  return (seconds === null || (Number.isSafeInteger(seconds) && validTrainTimestamp(feedAt + seconds * 1000)))
    && (delay === null || validTrainDelay(delay));
}

/** The same wire checks protect the app and a cold Worker reading its saved copy. */
export function parseLiveTrains(value: unknown): LiveTrainPacket | undefined {
  if (!record(value) || !only(value, ['v', 'source', 'receivedAt', 'feedAt', 'state', 'trains', 'omitted'])) return;
  const { v, source, receivedAt, feedAt, state, trains, omitted } = value;
  if (v !== 1 || source !== LIVE_TRAINS_SOURCE || !Array.isArray(trains) || trains.length > LIVE_TRAINS_MAX) return;
  const dated = validTrainTimestamp(receivedAt) && validTrainTimestamp(feedAt) && feedAt % 1000 === 0
    && freshTrainReading({ receivedAt, feedAt }, receivedAt);
  if (state === 'unavailable') {
    if (trains.length || Object.hasOwn(value, 'omitted')) return;
    if (dated) return { v, source, receivedAt, feedAt, state, trains: [] };
    if (receivedAt === null && feedAt === null) return unavailableTrains();
    return;
  }
  if (state !== 'live' || !dated) return;
  if (Object.hasOwn(value, 'omitted') && (typeof omitted !== 'number' || !Number.isSafeInteger(omitted) || omitted <= 0)) return;
  const seen = new Set<string>();
  for (const train of trains) {
    if (!record(train) || !only(train, ['n', 'd', 'l', 'x', 's'])) return;
    const { n, d, l, x, s } = train;
    if (typeof n !== 'string' || trainNumber(n) !== n || !validServiceDate(d)
      || typeof l !== 'string' || !railLineByCode(l) || (Object.hasOwn(train, 'x') && x !== true)
      || !Array.isArray(s) || s.length > LIVE_TRAIN_MAX_STOPS) return;
    for (const stop of s) if (!validStop(stop, feedAt)) return;
    const key = liveTrainKey(n, d);
    if (seen.has(key)) return;
    seen.add(key);
  }
  // Every permitted value is ASCII, so JSON character and UTF-8 byte counts agree.
  if (JSON.stringify(value).length <= LIVE_TRAINS_MAX_BYTES) return value as LiveTrainReading;
}
