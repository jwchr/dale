// A made-up one-road map and train timetable for the train tests. No NJ Transit file is used.
// @ts-expect-error plain ESM script without type declarations
import { buildRoads } from '../../scripts/build-roads.mjs';
import type { RoadPoint } from '../../src/domain/roads';

const METRES_PER_DEGREE = 111_194.9266;
export const eastOf = (from: RoadPoint, metres: number): RoadPoint =>
  ({ lat: from.lat, lon: from.lon + metres / (METRES_PER_DEGREE * Math.cos(from.lat * Math.PI / 180)) });

/** The gzipped map: one two-way 25 mph street running `metres` east from `start`. */
export function streetMap(start: RoadPoint, metres: number): Buffer {
  const nodes = [start, eastOf(start, metres)].map(({ lat, lon }, id) => ({ type: 'node', id, lat, lon }));
  return buildRoads({ osm3s: { timestamp_osm_base: '2026-12-01T00:00:00Z' }, elements: [
    ...nodes, { type: 'way', id: 1, nodes: [0, 1], tags: { highway: 'residential', maxspeed: '25 mph' } },
  ] }, [start.lat - 0.05, start.lon - 0.05, start.lat + 0.05, start.lon + 0.05]).gzip;
}

export type FixtureTrain = { number: string; line?: string; calls: [station: number, minute: number][] };
export const PENN = 0, SECAUCUS = 1, NEAR = 2, NEXT = 3, HOBOKEN = 4;

/** Stations by index: New York Penn, Secaucus, "Near" at `near` and "Next" at `next`. Every train runs on `date`. */
export const railFixture = (near: RoadPoint, next: RoadPoint, date: string, trains: FixtureTrain[]) => ({
  version: 1, source: { name: 'Test Rail', url: 'https://example.test/rail.zip' }, feedStart: date, feedEnd: date, sha256: 'a'.repeat(64),
  stations: [
    { name: 'New York Penn Station', lat: 40.7503, lon: -73.9927, stopIds: ['penn'] },
    { name: 'Secaucus Junction', lat: 40.7613, lon: -74.0758, stopIds: ['upper', 'lower'] },
    { name: 'Near', ...near, stopIds: ['near'] },
    { name: 'Next', ...next, stopIds: ['next'] },
    { name: 'Hoboken', lat: 40.7349, lon: -74.0277, stopIds: ['hoboken'] },
  ],
  services: [{ id: 'day', dates: [date] }],
  trips: trains.map(({ number, line = 'PASC', calls }) => ({
    line, trainNumber: number, headsign: 'Test', service: 0, calls: calls.map(([station, minute]) => [station, minute, minute, 0] as const),
  })),
});
