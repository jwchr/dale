import bindings from 'gtfs-realtime-bindings';
import { LIVE_MAX_AGE_MS } from '../src/domain/liveBus';
import { locationFix } from './busdv-archive';
import { CLOCK_SKEW_MS } from './normalize';

/**
 * NJ Transit's main GPS answer (getVehiclePositions) as rows of its list of every bus (BUSDV2 getVehicleLocations).
 * Stats and the live map count from that list. On Dec 28, 2026 it timed out four times in a row, from 7:36 to 7:38 AM, and
 * Stats showed a hole while the main answer held every bus. On that morning's answers the two named the same buses and
 * routes: 1,665 to 1,683 of about 1,680 were in both. The main answer keeps a bus for minutes after its last report, so
 * only reports within the live limit count, and each row carries its own report time (`reportedAt`), which the list never gives. It still names about 30 more, buses standing at their terminals. Undefined when the answer cannot be read or is itself old.
 */
export function mainFeedRows(bytes: Uint8Array, receivedAt: number): Record<string, unknown>[] | undefined {
  try {
    const { header, entity } = bindings.transit_realtime.FeedMessage.decode(bytes);
    const current = (seconds: unknown) => {
      const at = Number(seconds) * 1000;
      return at > 0 && at <= receivedAt + CLOCK_SKEW_MS && receivedAt - at <= LIVE_MAX_AGE_MS;
    };
    if (!current(header.timestamp)) return;
    const rows = entity.flatMap(({ vehicle }) => {
      const id = vehicle?.vehicle?.id, place = vehicle?.position;
      if (!vehicle || !id?.trim() || !place || !current(vehicle.timestamp)) return [];
      const row = { VehicleID: id, VehicleLat: place.latitude.toFixed(5), VehicleLong: place.longitude.toFixed(5), VehicleRoute: vehicle.trip?.routeId ?? '', reportedAt: Number(vehicle.timestamp) * 1000 };
      // A place the count would refuse (0,0 or off the globe) is no report: an answer of only those must leave the gap showing.
      return locationFix(row) ? [row] : [];
    });
    // An answer with no current bus cannot say the roads are empty.
    return rows.length ? rows : undefined;
  } catch { return; }
}
