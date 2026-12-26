import type { Dataset, Pattern, Stop, Trip } from '../../src/domain/types';
import { eastOf } from './railFixture';

export const PICK_NOW = '2026-11-20T00:20';
export const PICK_HOME = { lat: 40.90, lon: -74.03 };
export const pickStop = (id: string, metres: number, name = id): Stop => ({ id, name, ...eastOf(PICK_HOME, metres) });
export const pickDataset = (): Dataset => ({
  meta: { demo: false, source: 'Test schedule', feedVersion: 'picks01', builtAt: '2026-11-19T10:00:00Z', timezone: 'America/New_York', realtime: { provider: 'njt-bus-g2' } },
  routes: ['165', '166'].map(id => ({ id, shortName: id, longName: `Route ${id}` })),
  stops: [{ ...pickStop('start', 12_000, 'Port Authority Bus Terminal'), terminal: 'PABT' },
    pickStop('home', 0, 'Oak St'), pickStop('close', 2_750, 'Maple St')],
  patterns: [],
  trips: [],
  calendars: { night: { days: [false, false, false, true, false, false, false], start: '20261119', end: '20261119', added: [], removed: [] } },
});

/** Times are minutes after midnight of the service day, even for buses leaving the following morning. */
export function pickTrip(ds: Dataset, id: string, stopIds: string[], times: number[], pattern: Partial<Pattern> = {}, trip: Partial<Trip> = {}) {
  ds.patterns.push({ id, routeId: '165', directionId: 1, headsign: 'Oak St', stopIds, ...pattern });
  ds.trips.push({ id, patternId: id, serviceId: 'night', times: times.map(m => m * 60), ...trip });
}
