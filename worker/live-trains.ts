import bindings from 'gtfs-realtime-bindings';
import {
  freshTrainReading, LIVE_TRAIN_MAX_STOPS, LIVE_TRAINS_MAX, LIVE_TRAINS_MAX_BYTES, LIVE_TRAINS_SOURCE, liveTrainKey,
  parseLiveTrains, trainNumber, trainTrack, validTrainDelay, validTrainStopId, validTrainTimestamp,
  type LiveTrain, type LiveTrainReading, type LiveTrainStop,
} from '../src/domain/liveTrains';
import { railLineById } from '../src/domain/railLines';
import { validServiceDate } from '../src/domain/time';

const { FeedMessage, FeedHeader, TripDescriptor, TripUpdate } = bindings.transit_realtime;
const { SKIPPED, NO_DATA } = TripUpdate.StopTimeUpdate.ScheduleRelationship;
type Stop = bindings.transit_realtime.TripUpdate.IStopTimeUpdate;

function readStop(stop: Stop, feedAt: number): LiveTrainStop {
  const id = validTrainStopId(stop.stopId) ? stop.stopId : null;
  if (stop.scheduleRelationship === SKIPPED) return [id, null, null, null, true];
  if (!id || stop.scheduleRelationship === NO_DATA) return [id, null, null];

  const event = [stop.departure, stop.arrival].find(item => validTrainTimestamp(Number(item?.time) * 1000))
    ?? [stop.departure, stop.arrival].find(item => item && !Object.hasOwn(item, 'time')
      && Object.hasOwn(item, 'delay') && validTrainDelay(item.delay));
  const at = Number(event?.time) * 1000;
  const seconds = validTrainTimestamp(at) ? (at - feedAt) / 1000 : null;
  const delay = event && Object.hasOwn(event, 'delay') && validTrainDelay(event.delay) ? event.delay : null;
  const track = trainTrack(stop.stopTimeProperties?.stopHeadsign);
  return track ? [id, seconds, delay, track] : [id, seconds, delay];
}

const isZeroOnly = (stops: readonly Stop[], times: readonly LiveTrainStop[]) => times.length > 0
  && times.every((time, index) => time[2] === 0
    && [stops[index]?.arrival, stops[index]?.departure].every(event => !event || !Object.hasOwn(event, 'delay') || event.delay === 0));

/** Only the public train number, service date, line and stop updates leave this reader. */
export function readTrainUpdates(bytes: Uint8Array, receivedAt: number): LiveTrainReading | undefined {
  try {
    const { header, entity } = FeedMessage.decode(bytes);
    const feedAt = Number(header.timestamp) * 1000;
    if (!validTrainTimestamp(receivedAt) || !validTrainTimestamp(feedAt) || !freshTrainReading({ feedAt, receivedAt }, receivedAt)
      || header.incrementality !== FeedHeader.Incrementality.FULL_DATASET) return;

    const unique = new Map<string, { train?: LiveTrain; end: number } | null>();
    const nonZeroLines = new Set<string>();
    let omitted = 0;
    for (const row of entity) {
      const update = row.tripUpdate, trip = update?.trip;
      const n = trainNumber(row.id), d = trip?.startDate, l = railLineById(trip?.routeId ?? '')?.code;
      const x = trip?.scheduleRelationship === TripDescriptor.ScheduleRelationship.CANCELED;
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
      const end = s?.reduce((last, stop) => stop[1] ?? last, Infinity) ?? Infinity;
      unique.set(key, { train: l && s ? { n, d, l, ...(x && { x }), s } : undefined, end });
    }

    const running = new Map<string, number>();
    const candidates = [];
    for (const candidate of unique.values()) {
      if (!candidate) continue;
      const { train, end } = candidate;
      if (!train) { omitted++; continue; }
      if (!train.x) running.set(train.l, (running.get(train.l) ?? 0) + 1);
      candidates.push({ train, end });
    }
    candidates.sort((a, b) => a.end - b.end || Number(a.train.n) - Number(b.train.n) || a.train.d.localeCompare(b.train.d));
    const packet: LiveTrainReading = { v: 1, source: LIVE_TRAINS_SOURCE, receivedAt, feedAt, state: 'live', trains: [] };
    const trains: LiveTrain[] = [];
    let size = JSON.stringify(packet).length;
    for (const { train } of candidates) {
      // PRIN is a known zero-only source. For other lines, require three distinct running trains
      // and zero at every reported stop in this answer. Do not carry the inference across polls.
      const zeroOnly = train.l === 'PRIN' || ((running.get(train.l) ?? 0) >= 3 && !nonZeroLines.has(train.l));
      const entry = zeroOnly ? { ...train, s: train.s.map(([id, seconds, , ...rest]): LiveTrainStop => [id, seconds, null, ...rest]) } : train;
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
