import bindings from 'gtfs-realtime-bindings';
import {
  FILLER_DELAY, freshTrainReading, LIVE_TRAIN_MAX_STOPS, LIVE_TRAINS_MAX, LIVE_TRAINS_MAX_BYTES, LIVE_TRAINS_SOURCE, liveTrainKey,
  parseLiveTrains, trainNumber, validTrainDelay, validTrainStopId, validTrainTimestamp,
  type LiveTrain, type LiveTrainReading, type LiveTrainStop,
} from '../src/domain/liveTrains';
import { railLineById } from '../src/domain/railLines';
import { validServiceDate } from '../src/domain/time';

const { FeedMessage, FeedHeader, TripDescriptor, TripUpdate } = bindings.transit_realtime;
const { SKIPPED, NO_DATA } = TripUpdate.StopTimeUpdate.ScheduleRelationship;
const { CANCELED, DELETED } = TripDescriptor.ScheduleRelationship;
type Stop = bindings.transit_realtime.TripUpdate.IStopTimeUpdate;
type StopEvent = bindings.transit_realtime.TripUpdate.IStopTimeEvent;

/** The filler comes as a delay, or as a time with no delay that is 99 minutes after its own schedule. */
const isFiller = (event?: StopEvent | null) => !!event
  && (Object.hasOwn(event, 'delay') ? event.delay : Number(event.time) - Number(event.scheduledTime)) === FILLER_DELAY;

function readStop(stop: Stop, feedAt: number): LiveTrainStop {
  const id = validTrainStopId(stop.stopId) ? stop.stopId : null;
  // NJ Transit also marks the stops it has not worked out yet as skipped, with no time (seen just after a train is first listed, Dec 23, 2026). A stop it really drops keeps its time.
  if (id && stop.scheduleRelationship === SKIPPED
    && [stop.departure, stop.arrival].some(event => validTrainTimestamp(Number(event?.time) * 1000))) return [id, null, null, true];
  if (!id || stop.scheduleRelationship === SKIPPED || stop.scheduleRelationship === NO_DATA
    || isFiller(stop.departure) || isFiller(stop.arrival)) return [id, null, null];

  const event = [stop.departure, stop.arrival].find(item => validTrainTimestamp(Number(item?.time) * 1000))
    ?? [stop.departure, stop.arrival].find(item => item && !Object.hasOwn(item, 'time')
      && Object.hasOwn(item, 'delay') && validTrainDelay(item.delay));
  const at = Number(event?.time) * 1000;
  const seconds = validTrainTimestamp(at) ? (at - feedAt) / 1000 : null;
  const delay = event && Object.hasOwn(event, 'delay') && validTrainDelay(event.delay) ? event.delay : null;
  return [id, seconds, delay];
}

const isZeroOnly = (stops: readonly Stop[], times: readonly LiveTrainStop[]) => times.length > 0
  && times.every((time, index) => time[2] === 0
    && [stops[index]?.arrival, stops[index]?.departure].every(event => !event || !Object.hasOwn(event, 'delay') || event.delay === 0));

/** Only train numbers, service dates, stop times, delays, cancelled trains and skipped stops leave this reader (D125, D126). A removed train is left out and counted. */
export function readTrainUpdates(bytes: Uint8Array, receivedAt: number): LiveTrainReading | undefined {
  try {
    const { header, entity } = FeedMessage.decode(bytes);
    const feedAt = Number(header.timestamp) * 1000;
    if (!validTrainTimestamp(receivedAt) || !validTrainTimestamp(feedAt) || !freshTrainReading({ feedAt, receivedAt }, receivedAt)
      || header.incrementality !== FeedHeader.Incrementality.FULL_DATASET) return;

    const unique = new Map<string, { train?: LiveTrain; line?: string; end: number } | null>();
    const nonZeroLines = new Set<string>();
    let omitted = 0;
    for (const row of entity) {
      const update = row.tripUpdate, trip = update?.trip;
      const n = trainNumber(row.id), d = trip?.startDate, l = railLineById(trip?.routeId ?? '')?.code;
      const x = trip?.scheduleRelationship === CANCELED || trip?.scheduleRelationship === DELETED;
      const canceled = trip?.scheduleRelationship === CANCELED && !row.isDeleted;
      if (!n || !validServiceDate(d)) {
        if (l && !x && !row.isDeleted) nonZeroLines.add(l);
        omitted++;
        continue;
      }
      const stops = update?.stopTimeUpdate ?? [];
      const s = !row.isDeleted && stops.length <= LIVE_TRAIN_MAX_STOPS ? stops.map(stop => readStop(stop, feedAt)) : undefined;
      if (l && !x && (!s || !isZeroOnly(stops, s))) nonZeroLines.add(l);
      const key = liveTrainKey(n, d);
      if (unique.has(key)) {
        if (unique.get(key) !== null) omitted++;
        unique.set(key, null);
        omitted++;
        continue;
      }
      // A cancelled train goes first, so the size limits never drop it.
      const end = canceled ? -Infinity : s?.reduce((last, stop) => stop[1] ?? last, Infinity) ?? Infinity;
      unique.set(key, { train: l && canceled ? { n, d, s: [], x: true } : l && s && !x ? { n, d, s } : undefined, line: l, end });
    }

    const running = new Map<string, number>();
    const candidates = [];
    for (const candidate of unique.values()) {
      if (!candidate) continue;
      const { train, line, end } = candidate;
      if (!train || !line) { omitted++; continue; }
      if (!train.x) running.set(line, (running.get(line) ?? 0) + 1);
      candidates.push({ train, line, end });
    }
    candidates.sort((a, b) => a.end - b.end || Number(a.train.n) - Number(b.train.n) || a.train.d.localeCompare(b.train.d));
    const packet: LiveTrainReading = { v: 1, source: LIVE_TRAINS_SOURCE, receivedAt, feedAt, state: 'live', trains: [] };
    const trains: LiveTrain[] = [];
    let size = JSON.stringify(packet).length;
    for (const { train, line } of candidates) {
      // Only zeros at every reported stop of a line in this answer are doubted. PRIN is a known zero-only
      // source with too few trains to count; other lines need three distinct running trains. Do not carry the inference across polls.
      const zeroOnly = !nonZeroLines.has(line) && (line === 'PRIN' || (running.get(line) ?? 0) >= 3);
      const entry = zeroOnly ? { ...train, s: train.s.map(([id, seconds]): LiveTrainStop => [id, seconds, null]) } : train;
      const entrySize = JSON.stringify(entry).length + (trains.length ? 1 : 0);
      const dropped = omitted + candidates.length - trains.length - 1;
      if (trains.length === LIVE_TRAINS_MAX || size + entrySize + (dropped ? `,"omitted":${dropped}`.length : 0) > LIVE_TRAINS_MAX_BYTES) break;
      trains.push(entry);
      size += entrySize;
    }
    omitted += candidates.length - trains.length;
    return { ...packet, trains, ...(omitted > 0 && { omitted }) };
  } catch { return undefined; }
}

export function readSavedTrainUpdates(value: unknown): LiveTrainReading | undefined {
  const packet = parseLiveTrains(value);
  if (packet?.state === 'live') return packet;
}
