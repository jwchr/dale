// Build an offline stop-to-stop walk table. Source: © OpenStreetMap contributors, ODbL 1.0.
// https://www.openstreetmap.org/copyright
// Save the response to this Overpass query, then pass it as --osm:
// [out:json][timeout:900][maxsize:2000000000];
// way["highway"]["highway"!~"^(motorway|motorway_link|construction|proposed|raceway|bus_guideway|abandoned|platform)$"]["foot"!~"^(no|private)$"]["access"!~"^(no|private)$"]["area"!="yes"](40.74,-74.27,41.01,-73.93)
// ->.walk;
// (.walk;>;);
// out skel qt;
// way.walk["highway"~"^(trunk|trunk_link)$"];
// out tags qt;
// The last line repeats ramps and divided highways with their tags only, so noWalking() can drop them.
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { parseDataset } from '../src/domain/dataset.ts';
import { distanceM, hasCoordinates } from '../src/domain/direction.ts';

const MAX_M = 800;
/** One mile to the nearest 10 m, as walks are stored: the longest walk offered from a train station to a rider's stop. */
const STATION_MAX_M = 1_610;
const SNAP_M = 60;
const METRES_PER_DEGREE = Math.PI * 6_371_000 / 180;
const CELL_DEGREES = 0.001;
const cell = (degrees) => Math.floor(degrees / CELL_DEGREES);
const cellKey = (x, y) => x + ',' + y;
const byId = (a, b) => a < b ? -1 : a > b ? 1 : 0;

const WALK_ALLOWED = /^(yes|designated|permissive)$/;
const SIDEWALK = /^(yes|both|left|right)$/;
// A ramp or a divided highway is a walk only where the map shows a sidewalk or allows walking on it.
// Many of them (Route 3 in Clifton, half of Route 17) carry no foot=no tag at all.
export function noWalking(tags) {
  if (tags.highway !== 'trunk_link' && !(tags.highway === 'trunk' && tags.oneway === 'yes')) return false;
  if (WALK_ALLOWED.test(tags.foot ?? '')) return false;
  return !['sidewalk', 'sidewalk:both', 'sidewalk:left', 'sidewalk:right'].some(key => SIDEWALK.test(tags[key] ?? ''));
}

// The grid contains segment bounding boxes. Search only cells touching the stop's snap radius.
function indexWays(elements) {
  const nodes = new Map();
  const blocked = new Set();
  for (const element of elements) {
    if (element.type === 'node') nodes.set(element.id, element);
    else if (element.type === 'way' && !element.nodes && element.tags && noWalking(element.tags)) blocked.add(element.id);
  }
  const grid = new Map();
  const edges = new Map();
  for (const way of elements) {
    if (way.type !== 'way' || !way.nodes) continue;
    for (let i = 1; i < way.nodes.length; i++) {
      const a = nodes.get(Math.min(way.nodes[i - 1], way.nodes[i]));
      const b = nodes.get(Math.max(way.nodes[i - 1], way.nodes[i]));
      if (!a || !b) throw new Error('Overpass response is missing a way node. Fetch the full query again.');
      if (a === b) continue;
      const key = a.id + ',' + b.id;
      const seen = edges.get(key);
      // A segment shared with a walkable way stays walkable.
      if (seen) { if (!blocked.has(way.id)) seen.blocked = false; continue; }
      const edge = { a, b, blocked: blocked.has(way.id) };
      edges.set(key, edge);
      for (let x = cell(Math.min(a.lon, b.lon)); x <= cell(Math.max(a.lon, b.lon)); x++) {
        for (let y = cell(Math.min(a.lat, b.lat)); y <= cell(Math.max(a.lat, b.lat)); y++) {
          const key = cellKey(x, y);
          const list = grid.get(key);
          if (list) list.push(edge);
          else grid.set(key, [edge]);
        }
      }
    }
  }
  return { edges, grid };
}

function snapStop(stop, grid) {
  const cosLat = Math.cos(stop.lat * Math.PI / 180);
  const latRadius = SNAP_M / METRES_PER_DEGREE;
  // Use the smallest longitude scale across the search band to cover all candidate cells.
  const lonRadius = latRadius / Math.cos((Math.abs(stop.lat) + latRadius) * Math.PI / 180);
  const candidates = new Set();
  for (let x = cell(stop.lon - lonRadius); x <= cell(stop.lon + lonRadius); x++) {
    for (let y = cell(stop.lat - latRadius); y <= cell(stop.lat + latRadius); y++) {
      for (const edge of grid.get(cellKey(x, y)) ?? []) candidates.add(edge);
    }
  }
  let nearest;
  for (const edge of candidates) {
    const { a, b } = edge;
    // Project in local metre proportions, so longitude does not count as much as latitude.
    const dx = (b.lon - a.lon) * cosLat;
    const dy = b.lat - a.lat;
    const lengthSquared = dx ** 2 + dy ** 2;
    const fraction = lengthSquared
      ? Math.max(0, Math.min(1, (((stop.lon - a.lon) * cosLat) * dx + (stop.lat - a.lat) * dy) / lengthSquared))
      : 0;
    const point = fraction === 0 ? a : fraction === 1 ? b
      : { lat: a.lat + (b.lat - a.lat) * fraction, lon: a.lon + (b.lon - a.lon) * fraction };
    const metres = distanceM(stop, point);
    if (metres <= SNAP_M && (!nearest || metres < nearest.metres)) {
      nearest = { stop, edge, fraction, point, metres };
    }
  }
  return nearest;
}

function buildGraph(elements, stops) {
  const { edges, grid } = indexWays(elements);
  const snapped = new Map();
  const onEdge = new Map();
  let highwayStops = 0;
  for (const stop of stops) {
    const snap = snapStop(stop, grid);
    // A stop on a highway shoulder has no mapped walk; it keeps the labeled straight line.
    if (snap?.edge.blocked) highwayStops++;
    if (!snap || snap.edge.blocked) continue;
    snapped.set(stop.id, snap);
    const list = onEdge.get(snap.edge);
    if (list) list.push(snap);
    else onEdge.set(snap.edge, [snap]);
  }
  const graph = new Map();
  const connect = (from, to) => {
    const metres = distanceM(from, to);
    for (const [a, b] of [[from, to], [to, from]]) {
      const list = graph.get(a);
      if (list) list.push({ node: b, metres });
      else graph.set(a, [{ node: b, metres }]);
    }
  };
  for (const edge of edges.values()) {
    if (edge.blocked) continue;
    let previous = edge.a;
    let fraction = 0;
    for (const snap of onEdge.get(edge)?.sort((a, b) => a.fraction - b.fraction) ?? []) {
      if (snap.fraction > fraction) {
        connect(previous, snap.point);
        previous = snap.point;
        fraction = snap.fraction;
      }
      // Stops at the same point share a vertex, including at an existing OSM endpoint.
      snap.node = previous;
    }
    if (previous !== edge.b) connect(previous, edge.b);
  }
  return { graph, snapped, highwayStops };
}

class MinHeap {
  items = [];

  push(entry) {
    const items = this.items;
    let i = items.length;
    while (i > 0) {
      const parent = Math.floor((i - 1) / 2);
      if (items[parent].metres <= entry.metres) break;
      items[i] = items[parent];
      i = parent;
    }
    items[i] = entry;
  }

  pop() {
    const items = this.items;
    const first = items[0];
    const last = items.pop();
    if (!items.length) return first;
    let i = 0;
    while (2 * i + 1 < items.length) {
      const left = 2 * i + 1;
      const right = left + 1;
      const child = right < items.length && items[right].metres < items[left].metres ? right : left;
      if (last.metres <= items[child].metres) break;
      items[i] = items[child];
      i = child;
    }
    items[i] = last;
    return first;
  }
}

function distancesFrom(graph, start, maxM = MAX_M) {
  const distances = new Map([[start.node, start.metres]]);
  const queue = new MinHeap();
  queue.push({ node: start.node, metres: start.metres });
  while (queue.items.length) {
    const current = queue.pop();
    if (current.metres !== distances.get(current.node)) continue;
    for (const edge of graph.get(current.node) ?? []) {
      const metres = current.metres + edge.metres;
      if (metres > maxM || metres >= (distances.get(edge.node) ?? Infinity)) continue;
      distances.set(edge.node, metres);
      queue.push({ node: edge.node, metres });
    }
  }
  return distances;
}

// Ids of stations inside the graph, apart from every stop id.
const STATION = 'station:';

// Walks of up to a mile from each train station to the stops around it. A station too far from a mapped path has no row.
function stationTable(graph, snapped, stations, stops, round5) {
  const at = {}, walks = {};
  for (const station of stations) {
    const start = snapped.get(station.id);
    if (!start) continue;
    const distances = distancesFrom(graph, start, STATION_MAX_M);
    const near = [];
    for (const stop of stops) {
      const end = snapped.get(stop.id);
      const walk = end ? (distances.get(end.node) ?? Infinity) + end.metres : Infinity;
      if (walk <= STATION_MAX_M) near.push([stop.id, Math.round(walk / 10) * 10]);
    }
    at[station.name] = [round5(station.lat), round5(station.lon)];
    walks[station.name] = near.sort(([a, m], [b, n]) => m - n || byId(a, b)).flat();
  }
  return { maxM: STATION_MAX_M, at, walks };
}

export function buildWalks(osm, schedule, rail) {
  const osmBase = osm?.osm3s?.timestamp_osm_base;
  if (!Number.isFinite(Date.parse(osmBase)) || !Array.isArray(osm?.elements) || osm.remark
      || !osm.elements.some(element => element.type === 'way')) {
    throw new Error('Invalid or incomplete Overpass response. Fetch the full query again.');
  }
  if (!osm.elements.some(element => element.type === 'way' && !element.nodes && element.tags)) {
    throw new Error('Overpass response has no highway tags. Fetch the full query again, including its last two lines.');
  }
  const stops = schedule.stops.filter(hasCoordinates).sort((a, b) => byId(a.id, b.id));
  const stations = (rail?.stations ?? []).filter(hasCoordinates).map(({ name, lat, lon }) => ({ id: STATION + name, name, lat, lon }))
    .sort((a, b) => byId(a.id, b.id));
  const { graph, snapped, highwayStops } = buildGraph(osm.elements, [...stops, ...stations]);
  // An empty row still proves a stop was snapped. An absent pair between two snapped stops
  // is outside walking range. An absent row leaves the distance unknown.
  const neighbours = new Map(stops.filter(stop => snapped.has(stop.id)).map(stop => [stop.id, []]));
  const ratios = [];
  const stats = { stops: schedule.stops.length, snapped: neighbours.size, highwayStops, walkingPairs: 0,
    straightPairs: 0, outsideWalkingRange: 0, unknownWalkingRange: 0 };
  for (const [i, stop] of stops.entries()) {
    const start = snapped.get(stop.id);
    const distances = start && distancesFrom(graph, start);
    for (let j = i + 1; j < stops.length; j++) {
      const other = stops[j];
      const end = snapped.get(other.id);
      const straight = distanceM(stop, other);
      if (straight <= MAX_M) stats.straightPairs++;
      if (!distances || !end) {
        if (straight <= MAX_M) stats.unknownWalkingRange++;
        continue;
      }
      const walk = (distances.get(end.node) ?? Infinity) + end.metres;
      if (walk > MAX_M) {
        if (straight <= MAX_M) stats.outsideWalkingRange++;
        continue;
      }
      stats.walkingPairs++;
      if (straight > 0) ratios.push(walk / straight);
      const rounded = Math.round(walk / 10) * 10;
      neighbours.get(stop.id).push([other.id, rounded]);
      neighbours.get(other.id).push([stop.id, rounded]);
    }
  }
  ratios.sort((a, b) => a - b);
  const middle = Math.floor(ratios.length / 2);
  const medianRatio = ratios.length % 2 ? ratios[middle] : (ratios[middle - 1] + ratios[middle]) / 2;
  const walks = Object.fromEntries([...neighbours].map(([id, list]) => [
    id, list.sort(([a, m], [b, n]) => m - n || byId(a, b)).flat(),
  ]));
  // Where each covered stop stood when measured (5 decimals, about 1 m), so a later schedule can keep
  // the walks of stops that did not move and drop those that did.
  const byStop = new Map(stops.map(s => [s.id, s]));
  const round5 = value => Math.round(value * 1e5) / 1e5;
  const stationWalks = stationTable(graph, snapped, stations, stops, round5);
  const at = Object.fromEntries([...neighbours.keys()].map(id => [id, [round5(byStop.get(id).lat), round5(byStop.get(id).lon)]]));
  return {
    table: { v: 1, source: '© OpenStreetMap contributors, ODbL 1.0', osmBase, feedVersion: schedule.meta.feedVersion, maxM: MAX_M, at, walks,
      ...(rail ? { stations: stationWalks } : {}) },
    stats: { ...stats, ...(rail ? { stations: stations.length, stationsSnapped: Object.keys(stationWalks.at).length } : {}), medianRatio: ratios.length ? medianRatio : null, p90Ratio: ratios[Math.ceil(ratios.length * 0.9) - 1] ?? null },
  };
}

function main() {
  const started = performance.now();
  const { values: { osm, schedule, rail, out } } = parseArgs({ options: {
    osm: { type: 'string' }, schedule: { type: 'string' }, rail: { type: 'string' }, out: { type: 'string' },
  } });
  if (!osm || !schedule || !out) throw new Error('Usage: node scripts/build-walks.mjs --osm <overpass.json> --schedule <schedule.json> [--rail <rail.json>] --out <walks.json>');
  const dataset = parseDataset(JSON.parse(readFileSync(schedule, 'utf8')));
  const { table, stats } = buildWalks(JSON.parse(readFileSync(osm, 'utf8')), dataset, rail && JSON.parse(readFileSync(rail, 'utf8')));
  const json = JSON.stringify(table);
  writeFileSync(out, json);
  const gzipBytes = gzipSync(json).byteLength;
  console.log(JSON.stringify({ ...stats, rawBytes: Buffer.byteLength(json), gzipBytes,
    seconds: Number(((performance.now() - started) / 1_000).toFixed(3)) }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
