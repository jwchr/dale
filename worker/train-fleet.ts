import bindings from 'gtfs-realtime-bindings';
import { railLineByCode, railLineById } from '../src/domain/railLines';

type TrainFix = { id: string; route: string; lat: number; lon: number; at: number };
export type TrainFleet = { sourceAt: number; fixes: TrainFix[] };

/** Decode the already-fetched answer. The IDs stay in the Worker. */
export function readTrainPositions(bytes: Uint8Array, receivedAt: number): TrainFix[] | undefined {
  try {
    const fixes = new Map<string, TrainFix>();
    for (const entity of bindings.transit_realtime.FeedMessage.decode(bytes).entity) {
      const report = entity.vehicle;
      const id = report?.vehicle?.id?.trim() || entity.id.trim();
      const routeId = report?.trip?.routeId;
      const line = routeId && railLineById(routeId);
      const pos = report?.position;
      const at = Number(report?.timestamp) * 1000;
      if (entity.isDeleted || !id || !line || !pos || !Number.isFinite(pos.latitude) || Math.abs(pos.latitude) > 90
        || !Number.isFinite(pos.longitude) || Math.abs(pos.longitude) > 180
        || !Number.isSafeInteger(at) || at <= 0 || at > receivedAt) continue;
      if (at > (fixes.get(id)?.at ?? 0)) fixes.set(id, { id, route: line.code, lat: pos.latitude, lon: pos.longitude, at });
    }
    return [...fixes.values()];
  } catch { return undefined; }
}

const MAX_SAVED_TRAINS = 1_000;
/** A saved copy that does not have exactly this shape is dropped; the next answer replaces it. */
export function readSavedTrains(value: unknown): TrainFleet | undefined {
  if (!value || typeof value !== 'object') return;
  const { sourceAt, fixes } = value as Record<string, unknown>;
  if (!Number.isSafeInteger(sourceAt) || !Array.isArray(fixes) || fixes.length > MAX_SAVED_TRAINS) return;
  const kept: TrainFix[] = [];
  for (const raw of fixes) {
    const { id, route, lat, lon, at } = (raw ?? {}) as Record<string, unknown>;
    if (typeof id !== 'string' || !id || typeof route !== 'string' || !railLineByCode(route)
      || typeof lat !== 'number' || Math.abs(lat) > 90 || typeof lon !== 'number' || Math.abs(lon) > 180
      || !Number.isSafeInteger(at) || (at as number) > (sourceAt as number)) return;
    kept.push({ id, route, lat, lon, at: at as number });
  }
  return { sourceAt: sourceAt as number, fixes: kept };
}
