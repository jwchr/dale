import { LIVE_SOURCE } from '../../src/domain/liveBus';
import type { Dataset } from '../../src/domain/types';
import type { TroubleBatch } from '../../worker/transit-trouble-reducer';

export const VEHICLE = 'SYNTH_ONLY_VEHICLE';
export const TRIP = 'SYNTH_ONLY_TRIP';
export const LOCATION = 'SYNTH_ONLY_LOCATION';
export const SECRET = 'SYNTH_ONLY_SECRET';
export const date = '20261201';
export const east = (time: string, day = '2026-12-01') => Date.parse(day + 'T' + time + '-05:00');
export const STOP = 'SYNTH_ONLY_STOP';
export const service = (time: number, id = TRIP, pattern = 'pattern') => ({
  id, patternId: pattern, serviceId: 'calendar', times: [time, time + 900], arrivals: [time, time + 900],
});
export function fixture(feedVersion = 'synthetic-a', trips: Dataset['trips'] = [service(8 * 3600), service(12 * 3600, 'other')]): Dataset {
  return {
    meta: { demo: false, source: SECRET, builtAt: '2026-12-01T00:00:00Z', timezone: 'America/New_York', feedVersion, realtime: { provider: 'njt-bus-g2' } },
    routes: [{ id: 'fake-route', shortName: '165', longName: 'Synthetic route' }, { id: 'outside', shortName: '161', longName: 'Outside report' }],
    stops: [{ id: STOP, name: LOCATION }, { id: 'synthetic-end', name: 'Synthetic terminal' }],
    patterns: [
      { id: 'pattern', routeId: 'fake-route', stopIds: [STOP, 'synthetic-end'], directionId: 0, headsign: 'Synthetic east' },
      { id: 'opposite', routeId: 'fake-route', stopIds: [STOP, 'synthetic-end'], directionId: 1, headsign: 'Synthetic west' },
      { id: 'outside', routeId: 'outside', stopIds: [STOP, 'synthetic-end'], directionId: 0, headsign: 'Synthetic outside' },
    ],
    trips,
    calendars: { calendar: { start: '20260101', end: '20281231', added: [], removed: [],
      days: [true, true, true, true, true, true, true] } },
  };
}
export function point(at: number, d = date, tripId = TRIP, vehicleId = VEHICLE, routeId = 'fake-route') {
  return { vehicleId, tripId, tripInstanceId: tripId + '@' + d, routeId, observedAt: at, qualification: 'matched' };
}
export function batch(ds: Dataset, receivedAt: number, points: ReturnType<typeof point>[] = [],
  stops: ReturnType<typeof point>[] = [], options: Partial<TroubleBatch> = {}): TroubleBatch {
  return {
    feedVersion: ds.meta.feedVersion, contextKey: 'fixture', receivedAt, census: points,
    quality: { source: LIVE_SOURCE, generatedAt: receivedAt, feedState: 'ok', censusAvailable: true, conflicts: 0, ghostFixesOmitted: false },
    records: stops.map((p) => ({
      source: LIVE_SOURCE, feedVersion: ds.meta.feedVersion, generatedAt: receivedAt, receivedAt,
      serviceDate: p.tripInstanceId.split('@')[1], route: '165',
      direction: ds.trips.find((t) => t.id === p.tripId)?.patternId === 'opposite' ? 1 : 0,
      observation: { ...p, location: LOCATION, ignored: SECRET, stopCall: { status: 'stopped_at', stopId: STOP, stopIndex: 0 } },
    })),
    ...options,
  };
}
