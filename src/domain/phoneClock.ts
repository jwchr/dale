export const LIVE_ANSWERED_AT_HEADER = 'x-dale-answered-at';
const CLOCK_TOLERANCE_MS = 10_000;

export const isLiveTimestamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && Number.isFinite(new Date(value).getTime());
export const isRailTimestamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 946_684_800_000 && value < 4_102_444_800_000;

/** Add this offset to server times before comparing them to the phone's clock. */
export function phoneClockOffset(receivedAt: unknown, arrivedAt: number): number {
  if (!isLiveTimestamp(receivedAt) || !isLiveTimestamp(arrivedAt)) return 0;
  const offset = arrivedAt - receivedAt;
  return Math.abs(offset) <= CLOCK_TOLERANCE_MS ? 0 : offset;
}

/** Use the source clock for posted wall times and comparisons against the timetable. */
export function serverClockTime(at: number, offset?: number): number {
  const original = at - (offset ?? 0);
  return isLiveTimestamp(original) ? original : at;
}

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
type Shift = (value: unknown) => unknown;
const shiftRows = (value: unknown, shift: Shift, limit = Infinity): unknown =>
  Array.isArray(value) && value.length <= limit ? value.map(shift) : value;

/** Translate known live fields only. Keep malformed values intact for the protocol parsers. */
export function shiftLiveTimes(raw: unknown, kind: 'bus' | 'departures' | 'rail', arrivedAt: number, answeredAt?: string | null): unknown {
  const validTime = kind === 'rail' ? isRailTimestamp : isLiveTimestamp;
  if (!record(raw) || !validTime(raw.receivedAt)) return raw;
  // Only the Worker's sent-at clock says what time it is on the server. Without it (an older Worker),
  // receivedAt can be a minute old, and treating it as "now" would hide that age, so change nothing.
  if (answeredAt == null || !/^\d+$/.test(answeredAt)) return raw;
  const serverNow = Number(answeredAt);
  const offset = phoneClockOffset(serverNow, arrivedAt);
  if (!offset) return raw;

  function fields(value: Record<string, unknown>, ...keys: string[]) {
    const shifted = { ...value };
    for (const key of keys) {
      const time = value[key];
      if (validTime(time)) shifted[key] = time + offset;
    }
    return shifted;
  }
  const prediction: Shift = value => record(value) ? { ...fields(value, 'at', 'observedAt'), clockOffsetMs: offset } : value;
  const observation: Shift = value => record(value) ? { ...fields(value, 'observedAt', 'sourceAt'), clockOffsetMs: offset } : value;
  const feed: Shift = value => record(value) ? fields(value, 'timestamp') : value;
  const receipt = fields(raw, 'receivedAt');
  if (kind === 'rail') {
    const departure: Shift = value => record(value) ? { ...fields(value, 'scheduledAt', 'updatedAt'), clockOffsetMs: offset } : value;
    return { ...receipt, departures: shiftRows(raw.departures, departure, 40) };
  }

  const feeds = { vehicles: feed(raw.vehicles), updates: feed(raw.updates) };
  if (kind === 'bus') {
    return { ...fields(receipt, 'updatedAt', 'cancelledAt'), ...feeds,
      observations: shiftRows(raw.observations, observation, 10), predictions: shiftRows(raw.predictions, prediction) };
  }
  const departure: Shift = item => record(item) ? {
    ...fields(item, 'updatedAt', 'cancelledAt', 'gpsObservedAt'),
    ...(item.gps === undefined ? {} : { gps: observation(item.gps) }),
    ...(item.departure === undefined ? {} : { departure: prediction(item.departure) }),
    ...(item.boardingArrival === undefined ? {} : { boardingArrival: prediction(item.boardingArrival) }),
    ...(item.arrival === undefined ? {} : { arrival: prediction(item.arrival) }),
  } : item;
  return { ...receipt, ...feeds, items: shiftRows(raw.items, departure, 50) };
}
