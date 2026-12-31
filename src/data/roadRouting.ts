import { driveFrom, parseRoads, type Drive, type DriveOptions, type RoadGraph, type RoadPoint } from '../domain/roads';

export type RoadRequest =
  | { type: 'load'; url: string }
  | { type: 'drive'; id: number; from: RoadPoint; stops: readonly (RoadPoint | undefined)[]; opts?: DriveOptions };

export type RoadAnswer = { type: 'failed' } | {
  type: 'drive'; id: number;
  result: { state: 'outside' } | { state: 'ready'; mapDate: string; drives: readonly (Drive | undefined)[] };
};

/** 600 KB, or 1.1 MB for the wider one: a minute is enough even on a weak signal. Without a limit a stalled download never offers "Try again". */
export const ROADS_TIMEOUT_MS = 60_000;

export function roadRouting(send: (answer: RoadAnswer) => void, fetchRoads: typeof fetch = fetch) {
  let graph: Promise<RoadGraph> | undefined;
  return async (request: RoadRequest) => {
    try {
      if (request.type === 'load') {
        graph ??= (async () => {
          if (typeof DecompressionStream === 'undefined') throw new Error('Gzip unavailable');
          const response = await fetchRoads(request.url, { cache: 'no-cache', signal: AbortSignal.timeout(ROADS_TIMEOUT_MS) });
          if (!response.ok || !response.body) throw new Error('Road map unavailable');
          const unpacked = response.body.pipeThrough(new DecompressionStream('gzip'));
          return parseRoads(await new Response(unpacked).arrayBuffer());
        })();
        await graph;
      } else {
        const roads = await graph;
        if (!roads) throw new Error('Road map not loaded');
        const [south, west, north, east] = roads.header.box;
        const { lat, lon } = request.from;
        const inside = lat >= south && lat <= north && lon >= west && lon <= east;
        send({ type: 'drive', id: request.id, result: inside
          ? { state: 'ready', mapDate: roads.header.osmBase, drives: driveFrom(roads, request.from, request.stops, request.opts) }
          : { state: 'outside' } });
      }
    } catch {
      send({ type: 'failed' });
    }
  };
}
