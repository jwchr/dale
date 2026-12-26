import bindings from 'gtfs-realtime-bindings';
import type { TrainStop, TrainUpdate, TrainUpdateFeed } from '../src/domain/trainLateness';

const rt = bindings.transit_realtime;
const tripStatus = rt.TripDescriptor.ScheduleRelationship;
const stopStatus = rt.TripUpdate.StopTimeUpdate.ScheduleRelationship;

function seconds(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && n <= 8.64e12 ? n : undefined;
}

/** Decode a saved rail TripUpdates protobuf. Arrival proof always comes from the arrival event. */
export function decodeTrainLatenessFeed(bytes: Uint8Array, savedAt: number): TrainUpdateFeed | undefined {
  if (!Number.isSafeInteger(savedAt) || savedAt <= 0) return;
  try {
    const decoded = rt.FeedMessage.decode(bytes);
    const timestamp = seconds(decoded.header.timestamp);
    // A partial answer would make missing stops look removed.
    if (timestamp === undefined || decoded.header.incrementality !== rt.FeedHeader.Incrementality.FULL_DATASET) return;
    const trains: TrainUpdate[] = [];
    for (const entity of decoded.entity) {
      const update = entity.tripUpdate;
      if (!update || entity.isDeleted) continue;
      const trainNumber = entity.id.trim();
      const { startDate, routeId, scheduleRelationship } = update.trip;
      const stops: TrainStop[] = [];
      for (const updateStop of update.stopTimeUpdate ?? []) {
        const { stopId, arrival, departure } = updateStop;
        if (!stopId) continue;
        const scheduledTime = seconds(arrival?.scheduledTime);
        const departureScheduledTime = scheduledTime === undefined ? seconds(departure?.scheduledTime) : undefined;
        const time = seconds(arrival?.time);
        // Protobuf supplies zero for an omitted delay, but zero is also a real value.
        const delay = arrival && Object.hasOwn(arrival, 'delay') ? arrival.delay ?? undefined : undefined;
        stops.push({ stopId, skipped: updateStop.scheduleRelationship === stopStatus.SKIPPED,
          ...(scheduledTime !== undefined && { scheduledTime }),
          ...(departureScheduledTime !== undefined && { departureScheduledTime }), ...(time !== undefined && { time }),
          ...(delay !== undefined && { delay }) });
      }
      trains.push({ trainNumber, ...(startDate && { startDate }), ...(routeId && { route: routeId }), stops,
        canceled: scheduleRelationship === tripStatus.CANCELED || scheduleRelationship === tripStatus.DELETED });
    }
    return { header: { timestamp }, savedAt, trains };
  } catch {
    return undefined;
  }
}
