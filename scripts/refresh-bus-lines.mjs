#!/usr/bin/env node
// The streets every NJ Transit bus route drives, for the live map (src/domain/busLines.ts).
//   node scripts/refresh-bus-lines.mjs --out public/data/bus-lines.json [--zip <bus_data.zip>]
// It runs before each site build (.github/workflows/ci.yml), so the streets change with NJ Transit's schedule. A file that cannot be read or
// lost many routes is not used: the copy saved in the repository stays. An old copy does little harm, since a bus that is not on its
// route's saved streets is drawn along the way it really drove.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { strFromU8, unzipSync } from 'fflate';
import { BUS_LINES_VERSION, decodeLine, encodeLine, parseBusLines, routeNumber } from '../src/domain/busLines.ts';
import { parseCsv } from './gtfs-lib.mjs';

const SOURCE = { name: 'NJ Transit bus GTFS (bus_data.zip)', url: 'https://www.njtransit.com/bus_data.zip' };
const TABLES = new Set(['routes.txt', 'trips.txt', 'shapes.txt']);
const MAX_ZIP_BYTES = 192 * 1024 * 1024, MAX_TABLE_BYTES = 400 * 1024 * 1024, MAX_BYTES = 2_000_000;
/** A point that bends the line by less than this is left out: less than half a street's width. */
const BEND_M = 6;
const M_PER_DEGREE = 111_320;

export function readBusZip(bytes) {
  let expanded = 0;
  const zip = unzipSync(bytes, { filter: entry => {
    if (!TABLES.has(entry.name.split('/').at(-1))) return false;
    if ((expanded += entry.originalSize) > MAX_TABLE_BYTES) throw new Error('the tables are over 400 MiB');
    return true;
  } });
  return Object.fromEntries(Object.entries(zip).map(([path, data]) => [path.split('/').at(-1), strFromU8(data)]));
}

/** Shape points by shape, in order. Read by hand: the table has millions of rows. */
function readShapes(text) {
  const shapes = new Map();
  let from = text.indexOf('\n');
  const columns = text.slice(0, from).replace(/^\uFEFF/, '').trim().split(',').map(name => name.replaceAll('"', ''));
  const [id, lat, lon, order] = ['shape_id', 'shape_pt_lat', 'shape_pt_lon', 'shape_pt_sequence'].map(name => {
    const at = columns.indexOf(name);
    if (at < 0) throw new Error(`shapes.txt is missing column ${name}`);
    return at;
  });
  for (from++; from < text.length;) {
    const end = text.indexOf('\n', from), row = text.slice(from, end < 0 ? text.length : end).trim().split(',');
    from = end < 0 ? text.length : end + 1;
    if (row.length < columns.length) continue;
    const point = [Number(row[lat]), Number(row[lon]), Number(row[order])];
    // NJ Transit is all between these.
    if (!(point[0] > 38 && point[0] < 43 && point[1] > -77 && point[1] < -72 && Number.isFinite(point[2]))) throw new Error('shapes.txt has a place outside New Jersey and its neighbors');
    const key = row[id].replaceAll('"', ''), points = shapes.get(key);
    if (points) points.push(point); else shapes.set(key, [point]);
  }
  for (const points of shapes.values()) points.sort((a, b) => a[2] - b[2]);
  return shapes;
}

/** The fewest of the points that keep the line within BEND_M of all of them (Douglas-Peucker). */
export function straighten(points) {
  const across = M_PER_DEGREE * Math.cos(points[0][0] * Math.PI / 180), kept = new Uint8Array(points.length), open = [[0, points.length - 1]];
  kept[0] = kept[points.length - 1] = 1;
  while (open.length) {
    const [first, last] = open.pop(), a = points[first], b = points[last];
    const x = (b[1] - a[1]) * across, y = (b[0] - a[0]) * M_PER_DEGREE, long = x * x + y * y;
    let most = BEND_M, bend = -1;
    for (let i = first + 1; i < last; i++) {
      const px = (points[i][1] - a[1]) * across, py = (points[i][0] - a[0]) * M_PER_DEGREE, part = long ? Math.max(0, Math.min(1, (px * x + py * y) / long)) : 0;
      const off = Math.hypot(px - part * x, py - part * y);
      if (off > most) { most = off; bend = i; }
    }
    if (bend > 0) { kept[bend] = 1; open.push([first, bend], [bend, last]); }
  }
  return points.filter((_, i) => kept[i]);
}

export function buildBusLines(files) {
  for (const name of TABLES) if (typeof files[name] !== 'string') throw new Error(`missing ${name}`);
  const names = new Map(parseCsv(files['routes.txt']).map(route => [route.route_id, route.route_short_name]));
  const shapes = readShapes(files['shapes.txt']), routes = new Map(), encoded = new Map();
  for (const { route_id, shape_id } of parseCsv(files['trips.txt'])) {
    const name = names.get(route_id), points = shapes.get(shape_id);
    if (!name || !points || points.length < 2) continue;
    if (!encoded.has(shape_id)) encoded.set(shape_id, encodeLine(straighten(points)));
    const line = encoded.get(shape_id), key = routeNumber(name), lines = routes.get(key);
    if (!decodeLine(line)) continue;
    if (lines) lines.add(line); else routes.set(key, new Set([line]));
  }
  return parseBusLines({ version: BUS_LINES_VERSION, source: SOURCE,
    routes: Object.fromEntries([...routes].sort(([a], [b]) => a < b ? -1 : 1).map(([key, lines]) => [key, [...lines].sort()])) });
}

/** Why these lines must not replace the saved ones, or undefined when they may. */
export function busLinesRefusal(next, saved) {
  const had = Object.keys(saved.routes), has = had.filter(route => next.routes[route]?.length).length;
  if (has < had.length * 0.9) return `it has ${has} of the ${had.length} routes`;
  if (JSON.stringify(next).length > MAX_BYTES) return 'it is over 2 MB';
}

async function main() {
  const { values: { out, zip } } = parseArgs({ options: { out: { type: 'string' }, zip: { type: 'string' } } });
  if (!out) throw new Error('Usage: node scripts/refresh-bus-lines.mjs --out <file> [--zip <bus_data.zip>]');
  const read = () => { try { return parseBusLines(JSON.parse(readFileSync(out, 'utf8'))); } catch { return undefined; } }, saved = read();
  let bytes;
  if (zip) bytes = readFileSync(zip);
  else {
    const response = await fetch(SOURCE.url, { signal: AbortSignal.timeout(90_000) });
    if (!response.ok) throw new Error(`the download answered ${response.status}`);
    bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > MAX_ZIP_BYTES) throw new Error('the download is over 192 MiB');
  }
  const next = buildBusLines(readBusZip(bytes)), refusal = saved && busLinesRefusal(next, saved);
  if (refusal) throw new Error(refusal);
  writeFileSync(`${out}.next`, JSON.stringify(next));
  renameSync(`${out}.next`, out);
  console.log(`Bus lines: ${Object.keys(next.routes).length} routes, ${Object.values(next.routes).flat().length} shapes.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Never stops a publish: the live map does without the newest streets, and the saved ones stay.
  await main().catch(error => { console.log(`::warning::NJ Transit's bus lines were not used: ${error.message}. The saved ones stay.`); if (process.argv.includes('--zip')) process.exitCode = 1; });
}
