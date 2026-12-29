import bindings from 'gtfs-realtime-bindings';
import { readLoad, trainLoad, type Load } from '../src/domain/crowding';
import type { FleetPlace } from '../src/domain/fleet';
import { railLineByCode, railLineById } from '../src/domain/railLines';
import { placesBefore } from './vehicle-trail';

/** About six times the trains NJ Transit runs at rush hour (about 65, measured Dec 23, 2026); roughly 40 KB saved at most. */
export const MAX_TRAINS = 400;
/** Real train ids are a few characters; a longer one is not a train and would bloat the saved list. */
const MAX_ID = 120;
type TrainFix = { id: string; route: string; lat: number; lon: number; at: number; load?: Load; was?: readonly FleetPlace[] };
export type TrainFleet = { sourceAt: number; fixes: TrainFix[]; omitted?: number };

/** Decode the already-fetched answer. The IDs stay in the Worker. */
export function readTrainPositions(bytes: Uint8Array, receivedAt: number): Omit<TrainFleet, 'sourceAt'> | undefined {
  try {
    const fixes = new Map<string, TrainFix>();
    for (const entity of bindings.transit_realtime.FeedMessage.decode(bytes).entity) {
      const report = entity.vehicle;
      const id = report?.vehicle?.id?.trim() || entity.id.trim();
      const routeId = report?.trip?.routeId;
      const line = routeId && railLineById(routeId);
      const pos = report?.position;
      const at = Number(report?.timestamp) * 1000;
      if (entity.isDeleted || !id || id.length > MAX_ID || !line || !pos || !Number.isFinite(pos.latitude) || Math.abs(pos.latitude) > 90
        || !Number.isFinite(pos.longitude) || Math.abs(pos.longitude) > 180
        || !Number.isSafeInteger(at) || at <= 0 || at > receivedAt) continue;
      // An unsent field reads as 0, which would mean "empty", so only a sent one counts.
      const load = Object.hasOwn(report, 'occupancyStatus') ? trainLoad(report.occupancyStatus) : undefined;
      if (at > (fixes.get(id)?.at ?? 0)) fixes.set(id, { id, route: line.code, lat: pos.latitude, lon: pos.longitude, at, ...(load && { load }) });
    }
    // The list is saved with the stats checkpoint, so it stays small: the newest reports win.
    const omitted = fixes.size - MAX_TRAINS;
    return { fixes: [...fixes.values()].sort((a, b) => b.at - a.at).slice(0, MAX_TRAINS), ...(omitted > 0 && { omitted }) };
  } catch { return undefined; }
}

/** The new list with each train's earlier places added from the list before it. */
export function withPlaces(trains: TrainFleet, before: TrainFleet | undefined): TrainFleet {
  const held = new Map(before?.fixes.map(fix => [fix.id, fix]));
  return { ...trains, fixes: trains.fixes.map(fix => { const was = placesBefore(held.get(fix.id), fix.at); return was ? { ...fix, was } : fix; }) };
}

/** The list as it is saved: the earlier places stay in memory, so the saved copy stays small. */
export const savedTrains = (trains: TrainFleet): TrainFleet => ({ ...trains, fixes: trains.fixes.map(({ was: _, ...fix }) => fix) });

/** A saved copy that does not have exactly this shape is dropped; the next answer replaces it. */
export function readSavedTrains(value: unknown): TrainFleet | undefined {
  if (!value || typeof value !== 'object') return;
  const { sourceAt, fixes, omitted } = value as Record<string, unknown>;
  if (!Number.isSafeInteger(sourceAt) || (sourceAt as number) <= 0 || !Array.isArray(fixes) || fixes.length > MAX_TRAINS) return;
  const kept: TrainFix[] = [];
  for (const raw of fixes) {
    const { id, route, lat, lon, at, load: savedLoad } = (raw ?? {}) as Record<string, unknown>, load = readLoad(savedLoad);
    if (typeof id !== 'string' || !id || id.length > MAX_ID || typeof route !== 'string' || !railLineByCode(route)
      || !Number.isFinite(lat) || Math.abs(lat as number) > 90 || !Number.isFinite(lon) || Math.abs(lon as number) > 180
      || !Number.isSafeInteger(at) || (at as number) <= 0 || (at as number) > (sourceAt as number)) return;
    kept.push({ id, route, lat: lat as number, lon: lon as number, at: at as number, ...(load && { load }) });
  }
  return { sourceAt: sourceAt as number, fixes: kept, ...(typeof omitted === 'number' && Number.isSafeInteger(omitted) && omitted > 0 && { omitted }) };
}
