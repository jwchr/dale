import { distanceM, hasCoordinates } from './direction';

type Coordinates = { readonly lat: number; readonly lon: number };

export interface WalkTable {
  readonly v: 1;
  readonly source: string;
  readonly osmBase: string;
  readonly feedVersion: string;
  readonly maxM: number;
  /** Where each covered stop stood when its walks were measured. */
  readonly at: ReadonlyMap<string, Coordinates>;
  /** A row, even if empty, means the stop was matched to the walking network. */
  readonly walks: ReadonlyMap<string, ReadonlyMap<string, number>>;
}

/** A stop keeps its measured walks only while it stands within this many metres of where it was measured. */
export const SAME_STOP_M = 25;

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error('Invalid walking distances');
}

/** Throws if any part of the file is invalid. */
export function parseWalks(value: unknown): WalkTable {
  requireValid(record(value) && value.v === 1 && text(value.source) && text(value.osmBase)
    && Number.isFinite(Date.parse(value.osmBase)) && text(value.feedVersion)
    && typeof value.maxM === 'number' && Number.isSafeInteger(value.maxM) && value.maxM > 0 && record(value.walks));

  const walks = new Map<string, Map<string, number>>();
  for (const [from, pairs] of Object.entries(value.walks)) {
    requireValid(text(from) && Array.isArray(pairs) && pairs.length % 2 === 0);
    const row = new Map<string, number>();
    for (let i = 0; i < pairs.length; i += 2) {
      const [to, metres] = [pairs[i], pairs[i + 1]];
      requireValid(text(to) && to !== from && !row.has(to)
        && typeof metres === 'number' && Number.isFinite(metres) && metres >= 0 && metres <= value.maxM);
      row.set(to, metres);
    }
    walks.set(from, row);
  }
  requireValid(record(value.at) && Object.keys(value.at).length === walks.size);
  const at = new Map<string, Coordinates>();
  for (const id of walks.keys()) {
    const point = value.at[id];
    requireValid(Array.isArray(point) && point.length === 2);
    const [lat, lon] = point as unknown[];
    requireValid(typeof lat === 'number' && typeof lon === 'number' && Math.abs(lat) <= 90 && Math.abs(lon) <= 180);
    at.set(id, { lat, lon });
  }
  return { v: 1, source: value.source, osmBase: value.osmBase, feedVersion: value.feedVersion, maxM: value.maxM, at, walks };
}

/** True when the table covers this stop and the stop has not moved since it was measured. */
export function walkCovers(table: WalkTable, stop: { id: string; lat?: number; lon?: number } | undefined): boolean {
  const measured = stop && table.at.get(stop.id);
  return !!measured && hasCoordinates(stop) && distanceM(measured, stop) <= SAME_STOP_M;
}

export function walkM(table: WalkTable, fromStopId: string, toStopId: string): number | undefined {
  return table.walks.get(fromStopId)?.get(toStopId);
}
