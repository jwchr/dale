import { LIVE_SOURCE, type LivePrediction } from '../../src/domain/liveBus';
import type { DepartureBatch, DepartureReport, DepartureRequest } from '../../src/domain/liveDepartures';
import type { RoadStop, RoadTime } from '../../src/domain/nyNow';
import type { Dataset, Pattern, Trip } from '../../src/domain/types';

export const NY_ZONE = 'America/New_York';
export const NY_DATE = '20261204';
export const NY_NOW = Date.parse('2026-12-04T12:00:00Z');
export const NY_MIN = 60_000;
// Deliberately synthetic location, stop names, and identifiers.
export const NY_ORIGIN = { lat: 40.55555, lon: -74.44444 };
export const NY_API = 'https://dale-live.test.workers.dev';
export const NY_SAVED_DATE = Date.parse('2026-11-30T15:00:00Z');
export const nyAt = (minutes: number) => NY_NOW + minutes * NY_MIN;
export const roadStop = (i: number): RoadStop => ({ id: 'stop-' + i, lat: Number((NY_ORIGIN.lat + i * .0003).toFixed(5)), lon: NY_ORIGIN.lon });
export const roadTime = (id: string, driveMin = 1, driveMeters = 483, walkMin: number | null = 6): RoadTime =>
  ({ id, driveMin, driveMeters, driveMiles: Math.round(driveMeters / 1609.344 * 10) / 10, walkMin });

export function nyDataset(stopCount = 2, trips: Trip[] = []): Dataset {
  const stops = Array.from({ length: stopCount }, (_, i) => ({ ...roadStop(i), city: 'Example Town', name: 'Example Avenue ' + i }));
  const ids = stops.map(s => s.id);
  const patterns: Pattern[] = [
    { id: 'local', routeId: 'r165', stopIds: [...ids, 'pabt'], directionId: 0, headsign: '165 NEW YORK LOCAL VIA EXAMPLE AVE' },
    { id: 'express', routeId: 'r164', stopIds: [ids[0]!, 'pabt'], directionId: 0, headsign: '164 NEW YORK TURNPIKE EXPRESS' },
  ];
  return {
    meta: { demo: false, realtime: { provider: 'njt-bus-g2' }, source: 'Synthetic Schedule', feedVersion: 'synthetic-ny', builtAt: '2026-12-01T10:00:00Z', timezone: NY_ZONE },
    routes: [{ id: 'r165', shortName: '165', longName: 'Example Local' }, { id: 'r164', shortName: '164', longName: 'Example Express' }],
    stops: [...stops, { id: 'pabt', name: 'Port Authority Bus Terminal', terminal: 'PABT' }],
    patterns, trips, calendars: {
      daily: { days: [true, true, true, true, true, true, true], start: '20260101', end: '20271231', added: [], removed: [] },
    },
  };
}
export function nyTrip(id: string, minutes: number[], patternId = 'local'): Trip {
  const times = minutes.map(value => Math.round((7 * 60 + value) * 60));
  return { id, patternId, serviceId: 'daily', times, arrivals: times };
}
export const prediction = (at: number, stopIndex: number, kind: 'departure' | 'arrival' = 'departure', observedAt = nyAt(-2/3)): LivePrediction =>
  ({ kind, at, stopIndex, observedAt });
export function nyPacket(ds: Dataset, queries: DepartureRequest[], report: (query: DepartureRequest) => Partial<DepartureReport> = () => ({})): DepartureBatch {
  return { v: 1, source: LIVE_SOURCE, feedVersion: ds.meta.feedVersion, receivedAt: NY_NOW,
    vehicles: { state: 'ok', timestamp: nyAt(-2/3) }, updates: { state: 'ok', timestamp: nyAt(-2/3) },
    items: queries.map(query => ({ query, ...report(query) })) };
}
