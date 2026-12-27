// Whether a phone's place is on the New York side of the Hudson (D97). The line is the New Jersey state border from
// the harbor to the Bronx, read from OpenStreetMap (relation US-NJ, Dec 27, 2026; ODbL, credited on the map).
import type { Dataset } from './types';
import { favoriteLeg, type Favorite } from './favorites';
import { isNyTerminal } from './place';

const BORDER: ReadonlyArray<readonly [lat: number, lon: number]> = [
  [40.6420, -74.0610], [40.6515, -74.0558], [40.6616, -74.0496], [40.6811, -74.0378], [40.6986, -74.0399], [40.7181, -74.0236], [40.7275, -74.0213],
  [40.7435, -74.0174], [40.7567, -74.0142], [40.7745, -74.0016], [40.7864, -73.9930], [40.7977, -73.9847], [40.8057, -73.9789],
  [40.8156, -73.9716], [40.8237, -73.9657], [40.8318, -73.9613], [40.8398, -73.9578], [40.8480, -73.9542], [40.8577, -73.9488],
  [40.8815, -73.9342], [40.8955, -73.9271], [40.9161, -73.9189],
];
const EAST_LIMIT = -73.70, MAX_ACCURACY_M = 2000, METERS_PER_LON = 84_300, METERS_PER_LAT = 111_050;

/** Meters to the nearest point of the border, not just straight across: the river runs at a slant. */
function metersToBorder(lat: number, lon: number): number {
  const [px, py] = [lon * METERS_PER_LON, lat * METERS_PER_LAT];
  return Math.min(...BORDER.slice(1).map(([lat2, lon2], i) => {
    const [lat1, lon1] = BORDER[i]!, ax = lon1 * METERS_PER_LON, ay = lat1 * METERS_PER_LAT;
    const dx = lon2 * METERS_PER_LON - ax, dy = lat2 * METERS_PER_LAT - ay;
    const along = Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
    return Math.hypot(px - ax - along * dx, py - ay - along * dy);
  }));
}

/** True only when the whole accuracy circle is east of the border; a fix over the river, or a rough one, is no answer. */
export function inNewYork(lat: number, lon: number, accuracyM: number): boolean {
  if (![lat, lon, accuracyM].every(Number.isFinite) || accuracyM < 0 || accuracyM > MAX_ACCURACY_M || lon > EAST_LIMIT) return false;
  const i = BORDER.findIndex(([north]) => north > lat);
  if (i < 1) return false;
  const [south, a] = BORDER[i - 1]!, [north, b] = BORDER[i]!;
  const border = a + (b - a) * (lat - south) / (north - south);
  return lon > border && metersToBorder(lat, lon) > accuracyM;
}

/** The direction that leaves from New York, for a saved trip with exactly one New York end. */
export function homeboundReversed(ds: Dataset, favorite: Favorite): boolean | undefined {
  const fromNy = [false, true].filter(reversed => isNyTerminal(ds.stops.find(s => s.id === favoriteLeg(ds, favorite, reversed)?.fromStopId)?.terminal));
  return fromNy.length === 1 ? fromNy[0] : undefined;
}
