export const LIVE_PATH = '/v1/path';
export const LIVE_PATH_SOURCE = 'Port Authority PATH';
export const LIVE_PATH_MAX_AGE_MS = 300_000;
export const LIVE_PATH_MAX_BYTES = 8_000;
export const LIVE_PATH_MAX_ROWS = 60;
const FUTURE_MS = 60_000;
const MAX_ARRIVAL_SECONDS = 2 * 60 * 60;

const stations = ['33S', '23S', '14S', '09S', 'CHR', 'HOB'] as const;
const targets = ['33S', 'HOB', 'JSQ', 'WTC', 'NWK'] as const;
type Station = typeof stations[number];
type Target = typeof targets[number];

export type PathArrival = {
  station: Station; direction: 'NJ' | 'NY'; target: Target; viaHoboken: boolean;
  /** Unix seconds, including the source clock's fractional second. */
  expectedAt: number; at: number;
};
export type LivePathReading = {
  v: 1; source: typeof LIVE_PATH_SOURCE; receivedAt: number; state: 'live';
  trains: readonly PathArrival[]; omitted?: number;
};
export type LivePathPacket = LivePathReading | {
  v: 1; source: typeof LIVE_PATH_SOURCE; receivedAt: number | null; state: 'unavailable'; trains: readonly [];
};

export const isPathStation = (value: unknown): value is Station => stations.some(station => station === value);
export const validPathReceipt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 8.64e15;
/** PATH can keep sending the same board, or an older one, so a reading is only as new as its newest row. */
export const livePathUntil = ({ receivedAt, trains }: LivePathReading) =>
  Math.min(receivedAt, Math.max(...trains.map(train => train.at)) * 1000) + LIVE_PATH_MAX_AGE_MS;
export const freshPathReading = (reading: LivePathReading, now: number) =>
  now <= livePathUntil(reading) && reading.receivedAt - now <= FUTURE_MS;

/** PATH dates each row itself, and a row can already be minutes old when Dale reads it. */
export const currentPathRow = ({ expectedAt, at }: PathArrival, now: number) =>
  expectedAt >= now / 1000 && now / 1000 - at <= LIVE_PATH_MAX_AGE_MS / 1000;

export function unavailablePath(last?: LivePathReading): Extract<LivePathPacket, { state: 'unavailable' }> {
  return { v: 1, source: LIVE_PATH_SOURCE, receivedAt: last?.receivedAt ?? null, state: 'unavailable', trains: [] };
}

export function validPathTime(at: number, expectedAt: number, receivedAt: number): boolean {
  const receipt = receivedAt / 1000;
  return at > 0 && at >= receipt - LIVE_PATH_MAX_AGE_MS / 1000 && at <= receipt + FUTURE_MS / 1000
    && expectedAt >= at && expectedAt <= receipt + MAX_ARRIVAL_SECONDS;
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const only = (value: Record<string, unknown>, fields: readonly string[]) =>
  Object.keys(value).every(key => fields.includes(key));

/** Check the same allowlist for cached app replies and the Worker's saved projection. */
export function parseLivePath(value: unknown): LivePathPacket | undefined {
  if (!record(value) || !only(value, ['v', 'source', 'receivedAt', 'state', 'trains', 'omitted'])) return;
  const { v, source, receivedAt, state, trains, omitted } = value;
  if (v !== 1 || source !== LIVE_PATH_SOURCE || !Array.isArray(trains) || trains.length > LIVE_PATH_MAX_ROWS) return;
  if (state === 'unavailable') {
    if (trains.length === 0 && !Object.hasOwn(value, 'omitted') && (receivedAt === null || validPathReceipt(receivedAt))) {
      return { v, source, receivedAt, state, trains: [] };
    }
    return;
  }
  // A board with no rows carries no time of its own, so it is never a live reading.
  if (state !== 'live' || trains.length === 0 || !validPathReceipt(receivedAt)) return;
  if (Object.hasOwn(value, 'omitted') && (typeof omitted !== 'number' || !Number.isSafeInteger(omitted) || omitted <= 0)) return;
  for (const row of trains) {
    if (!record(row) || !only(row, ['station', 'direction', 'target', 'viaHoboken', 'expectedAt', 'at'])) return;
    const { station, direction, target, viaHoboken, expectedAt, at } = row;
    if (!isPathStation(station) || (direction !== 'NJ' && direction !== 'NY') || !targets.some(code => code === target)
      || typeof viaHoboken !== 'boolean' || (viaHoboken && target !== '33S' && target !== 'JSQ')
      || typeof at !== 'number' || typeof expectedAt !== 'number' || !validPathTime(at, expectedAt, receivedAt)) return;
  }
  // All allowed keys and values are ASCII.
  if (JSON.stringify(value).length <= LIVE_PATH_MAX_BYTES) return value as LivePathReading;
}
