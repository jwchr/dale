import type { Line } from './deadReckon';
import { distanceM } from './direction.ts';
import type { MapRoads } from './mapRoads';

/** The streets every NJ Transit bus route drives, for the live map: public/data/bus-lines.json, made from NJ Transit's own schedule file by
 *  scripts/refresh-bus-lines.mjs. Dale's server knows only its own routes; every other bus was drawn straight on past its last report,
 *  across lots and into the wrong streets (Jeff, Dec 29, 2026: "turning down streets that they shouldn't be on"). */
export interface BusLines { version: 1; source: { name: string; url: string }; /** Encoded shapes by route number. */ routes: Readonly<Record<string, readonly string[]>> }
export const BUS_LINES_VERSION = 1;
/** Letters are left out ("165T" is under "165"), since the list of every bus may leave them out too. */
export const routeNumber = (route: string) => /^\d+/.exec(route)?.[0] ?? route;

const SCALE = 1e5, FIRST = 63, MORE = 32;
/** Places as the steps between them, in hundred-thousandths of a degree (about a meter), five bits to a character: Google's polyline format. */
export function encodeLine(places: readonly (readonly [number, number])[]): string {
  let text = '', lat = 0, lon = 0;
  const step = (by: number) => {
    let left = by < 0 ? ~(by << 1) : by << 1;
    for (; left >= MORE; left >>= 5) text += String.fromCharCode((left & 31 | MORE) + FIRST);
    text += String.fromCharCode(left + FIRST);
  };
  for (const place of places) {
    const nextLat = Math.round(place[0] * SCALE), nextLon = Math.round(place[1] * SCALE);
    step(nextLat - lat); step(nextLon - lon);
    lat = nextLat; lon = nextLon;
  }
  return text;
}

/** The line, with the meters along it; undefined when the text is not a whole line on the globe. */
export function decodeLine(text: string): Line | undefined {
  const line: [number, number, number][] = [], sums = [0, 0];
  let value = 0, shift = 0, axis = 0;
  for (let i = 0; i < text.length; i++) {
    const bits = text.charCodeAt(i) - FIRST;
    if (bits < 0 || bits > 63 || shift > 25) return;
    value |= (bits & 31) << shift; shift += 5;
    if (bits & MORE) continue;
    sums[axis]! += value & 1 ? ~(value >> 1) : value >> 1;
    value = 0; shift = 0; axis = 1 - axis;
    if (axis) continue;
    const lat = sums[0]! / SCALE, lon = sums[1]! / SCALE, before = line[line.length - 1];
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return;
    line.push([lat, lon, before ? before[2] + distanceM({ lat: before[0], lon: before[1] }, { lat, lon }) : 0]);
  }
  return shift || axis || line.length < 2 ? undefined : line;
}

export function parseBusLines(value: unknown): BusLines {
  const { version, routes, source } = (value ?? {}) as Partial<BusLines>;
  if (version !== BUS_LINES_VERSION || !routes || typeof routes !== 'object' || typeof source?.name !== 'string'
    || !Object.values(routes).every(shapes => Array.isArray(shapes) && shapes.every(shape => typeof shape === 'string'))) throw new Error('Not a file of bus lines');
  return value as BusLines;
}

/** Dale's own routes from its server, whose schedule changes every week, and every other route from the file. A route's shapes are read
 *  the first time one of its buses is on the map. */
export function withBusLines(own: MapRoads | undefined, file: BusLines | undefined): MapRoads | undefined {
  if (!file) return own;
  const read = new Map<string, readonly Line[]>();
  return { get: route => {
    const known = own?.get(route) ?? read.get(route);
    if (known) return known;
    const lines = (Object.hasOwn(file.routes, route) ? file.routes[route]! : []).flatMap(shape => { const line = decodeLine(shape); return line ? [line] : []; });
    read.set(route, lines);
    return lines;
  } };
}
