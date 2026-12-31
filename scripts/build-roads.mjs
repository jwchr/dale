// Build an offline car-routing graph. Source: © OpenStreetMap contributors, ODbL 1.0.
// https://www.openstreetmap.org/copyright
// Save the response to this Overpass query, then pass it as --osm:
// [out:json][timeout:600][maxsize:1500000000];
// way["highway"~"^(motorway|motorway_link|trunk|trunk_link|primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|unclassified|residential|living_street)$"]["area"!="yes"](40.74,-74.27,41.01,-73.93)->.r;
// .r out body qt;
// node(w.r);
// out skel qt;
// (node(w.r)["highway"~"^(traffic_signals|stop)$"];node(w.r)["barrier"];node(w.r)["access"];node(w.r)["vehicle"];node(w.r)["motor_vehicle"];node(w.r)["motorcar"];);
// out tags qt;
// rel["type"="restriction"](40.74,-74.27,41.01,-73.93);
// out body qt;
// The Charge tab's wider map (public/data/roads-wide.dat) comes from the same query over WIDE instead, and --wide.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { distanceM } from '../src/domain/direction.ts';
import { DRIVING_MODEL, ROAD_FORMAT } from '../src/domain/roads.ts';

const BOX = [40.74, -74.27, 41.01, -73.93];
/** Chargers up to 25 miles away: every street inside BOX, and beyond it only the roads that go somewhere. All of its streets would take a phone
 *  345 MB of memory; this takes about as much as BOX alone, and gave miles within 0.4 of all streets' for 9 of 10 drives (Dec 30, 2026). */
const WIDE = [40.45, -74.8, 41.36, -73.9], LOCAL = new Set(['residential', 'living_street', 'unclassified']);
const MAX_BYTES = 1_500_000;
const METRES_PER_DEGREE = Math.PI * 6_371_000 / 180;
const SCALE = ROAD_FORMAT.coordinateScale;
const CLASSES = new Map(DRIVING_MODEL.classes.map(({ highway }, i) => [highway, i]));
// Anything else, such as "destination", "customers" or "delivery", does not let every driver through.
const OPEN = /^(yes|permissive|designated|public)$/;
// The most specific tag wins: motorcar=yes opens a road marked access=private.
const CAR_ACCESS = ['motorcar', 'motor_vehicle', 'vehicle', 'access'];
const TRUCK_SIZE = /\b(height|width|length|weight|axleload|bogieweight|axles)\b/;
// A gate, bollard or chain that does not say cars may pass counts as closed: a detour is safer than a locked gate.
const PASSABLE = /^(toll_booth|entrance|height_restrictor|kerb|cattle_grid|border_control|no)$/;
const KM_PER_MILE = 1.609344;
const ENDPOINT = { lat: 0, lon: 0, control: 0 };

function drivingDirection({ oneway, junction, highway }) {
  if (oneway === '-1') return 2;
  if (oneway === 'yes' || (oneway !== 'no'
      && (/^(roundabout|circular)$/.test(junction) || /^(motorway|motorway_link)$/.test(highway)))) return 1;
  return 3;
}

function conditionalDirection(value) {
  let directions = 3;
  for (const [, rule] of (value ?? '').matchAll(/(?:^|;)\s*(yes|-1)\s*@/g)) {
    directions &= rule === 'yes' ? 1 : 2;
  }
  return directions;
}

function carAccess(tags, direction) {
  for (const key of CAR_ACCESS) {
    const value = (direction && tags[`${key}:${direction}`]) ?? tags[key];
    if (value !== undefined) return OPEN.test(value);
  }
}

function closedAtTimes(tags, direction) {
  return CAR_ACCESS.some(key => [`${key}:conditional`, `${key}:${direction}:conditional`].some(name =>
    [...(tags[name] ?? '').matchAll(/(?:^|;)\s*([a-z_]+)\s*@\s*(\([^)]*\)|[^;]*)/g)]
      .some(([, value, condition]) => !OPEN.test(value) && !TRUCK_SIZE.test(condition))));
}

const directionMask = allowed => Number(allowed('forward')) + 2 * Number(allowed('backward'));

function closedToCars(tags = {}) {
  const access = carAccess(tags);
  return access === undefined ? tags.barrier !== undefined && !PASSABLE.test(tags.barrier) : !access;
}

function postedSpeed(value) {
  const [, number, unit] = /^(\d+(?:\.\d+)?) ?(mph|km\/h|kmh|kph)?$/.exec(value ?? '') ?? [];
  // OpenStreetMap speeds without a unit are in km/h.
  const speed = Math.round(Number(number ?? 0) * 100 / (unit === 'mph' ? 1 : KM_PER_MILE));
  // A typing mistake such as 350 for 35 would promise a drive nobody can make. Fall back to the road class.
  return speed > 0 && speed <= DRIVING_MODEL.maxMph * 100 ? speed : 0;
}

function readOsm(osm, stats) {
  if (!Number.isFinite(Date.parse(osm?.osm3s?.timestamp_osm_base)) || !Array.isArray(osm.elements) || osm.remark) {
    throw new Error('Invalid or incomplete Overpass response. Fetch the full query again.');
  }
  const nodes = new Map();
  const controls = new Map();
  const closed = new Set();
  const ways = new Map();
  const restrictions = [];
  for (const element of osm.elements) {
    if (element.type === 'node') {
      if ('lat' in element || 'lon' in element) {
        const { lat, lon } = element;
        if (!Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lon) || Math.abs(lon) > 180) {
          throw new Error('Invalid Overpass node coordinates. Fetch the full query again.');
        }
        nodes.set(element.id, { lat, lon, hits: 0, junction: -1 });
      }
      const control = element.tags?.highway;
      if (closedToCars(element.tags)) closed.add(element.id);
      if (control === 'traffic_signals') controls.set(element.id, 1);
      if (control === 'stop' && !controls.has(element.id)) controls.set(element.id, 2);
    } else if (element.type === 'way') {
      const tags = element.tags ?? {};
      const road = CLASSES.get(tags.highway);
      const directions = drivingDirection(tags);
      const open = directions & directionMask(direction => carAccess(tags, direction) !== false);
      const always = open & directionMask(direction => !closedAtTimes(tags, direction));
      if (road === undefined || tags.area === 'yes' || !open) {
        stats.waysSkipped.accessOrClass++;
      } else if (tags.oneway === 'reversible') {
        stats.waysSkipped.reversible++;
      } else if (!always) {
        stats.waysSkipped.conditionalClosure++;
      } else {
        if (!Array.isArray(element.nodes) || element.nodes.length < 2) {
          throw new Error('Invalid Overpass way. Fetch the full query again.');
        }
        // A direction must remain legal during every listed time window.
        const allowed = always & conditionalDirection(tags['oneway:conditional']);
        if (!allowed) {
          stats.conditionalDirections.dropped++;
          continue;
        }
        if (allowed !== always) stats.conditionalDirections.narrowed++;
        const speed = postedSpeed(tags.maxspeed);
        ways.set(element.id, {
          ids: element.nodes, road, speed: speed === DRIVING_MODEL.classes[road].mph * 100 ? 0 : speed,
          directions: allowed, edges: [],
        });
      }
    } else if (element.type === 'relation' && element.tags?.type === 'restriction') {
      restrictions.push(element);
    }
  }
  for (const [id, node] of nodes) {
    node.control = controls.get(id) ?? 0;
    node.closed = closed.has(id);
  }
  for (const way of ways.values()) {
    for (const id of way.ids) {
      const node = nodes.get(id);
      if (!node) throw new Error('Overpass response is missing a way node. Fetch the full query again.');
      node.hits++;
    }
    nodes.get(way.ids[0]).end = true;
    nodes.get(way.ids.at(-1)).end = true;
  }
  return { nodes, ways, restrictions };
}

function splitWays(nodes, ways) {
  const junctions = [];
  const edges = [];
  const junction = node => {
    // Roads that meet at a closed gate each end there, so nothing drives through it.
    if (node.closed) return junctions.push({ ...node, out: [], in: [] }) - 1;
    if (node.junction === -1) {
      node.junction = junctions.length;
      junctions.push({ ...node, out: [], in: [] });
    }
    return node.junction;
  };
  for (const way of ways.values()) {
    const points = way.ids.map(id => nodes.get(id));
    let start = 0;
    for (let i = 1; i < points.length; i++) {
      const point = points[i];
      if (!point.end && !point.closed && point.hits < 2) continue;
      const a = junction(points[start]);
      const b = junction(point);
      const edge = { a, b, points: points.slice(start, i + 1), way, index: edges.length, order: way.edges.length };
      edges.push(edge);
      way.edges.push(edge);
      if (way.directions & 1) {
        junctions[a].out.push(b);
        junctions[b].in.push(a);
      }
      if (way.directions & 2) {
        junctions[b].out.push(a);
        junctions[a].in.push(b);
      }
      start = i;
    }
  }
  return { junctions, edges };
}

// Iterative Kosaraju. A one-way spur cannot keep an island connected in both directions.
function largestComponent(nodes) {
  const visited = new Uint8Array(nodes.length);
  const order = [];
  for (let id = 0; id < nodes.length; id++) {
    if (visited[id]) continue;
    const stack = [id];
    const offsets = [0];
    visited[id] = 1;
    while (stack.length) {
      const at = stack.length - 1;
      const next = nodes[stack[at]].out[offsets[at]++];
      if (next === undefined) {
        order.push(stack.pop());
        offsets.pop();
      } else if (!visited[next]) {
        visited[next] = 1;
        stack.push(next);
        offsets.push(0);
      }
    }
  }
  visited.fill(0);
  let largest = [];
  for (let i = order.length - 1; i >= 0; i--) {
    const start = order[i];
    if (visited[start]) continue;
    visited[start] = 1;
    const group = [start];
    for (let j = 0; j < group.length; j++) {
      for (const peer of nodes[group[j]].in) {
        if (visited[peer]) continue;
        visited[peer] = 1;
        group.push(peer);
      }
    }
    if (group.length > largest.length) largest = group;
  }
  return largest;
}

function keepShape(path) {
  const cos = Math.cos((path[0].lat + path.at(-1).lat) * Math.PI / 360);
  const tolerance = 7.8 / METRES_PER_DEGREE;
  const keep = [0];
  for (let i = 1; i < path.length - 1; i++) {
    if (path[i].control) keep.push(i);
  }
  keep.push(path.length - 1);
  const pending = keep.slice(1).map((end, i) => [keep[i], end]);
  // Douglas-Peucker between marked controls. Reserve 0.2 m for coordinate rounding.
  while (pending.length) {
    const [start, end] = pending.pop();
    const a = path[start];
    const b = path[end];
    const dx = (b.lon - a.lon) * cos;
    const dy = b.lat - a.lat;
    const length = dx * dx + dy * dy;
    let far = tolerance * tolerance;
    let farIndex = 0;
    for (let i = start + 1; i < end; i++) {
      const x = (path[i].lon - a.lon) * cos;
      const y = path[i].lat - a.lat;
      const t = length ? Math.min(1, Math.max(0, (x * dx + y * dy) / length)) : 0;
      const gap = (x - t * dx) ** 2 + (y - t * dy) ** 2;
      if (gap > far) {
        farIndex = i;
        far = gap;
      }
    }
    if (farIndex) {
      keep.push(farIndex);
      pending.push([start, farIndex], [farIndex, end]);
    }
  }
  const shape = [];
  for (const i of keep.sort((a, b) => a - b)) {
    const { lat, lon, control } = path[i];
    const rounded = { lat: Math.round(lat * SCALE), lon: Math.round(lon * SCALE), control };
    const previous = shape.at(-1);
    if (previous?.lat === rounded.lat && previous.lon === rounded.lon && i < path.length - 1) {
      previous.control ||= control;
    } else {
      if (previous?.lat === rounded.lat && previous.lon === rounded.lon && shape.length > 1) shape.pop();
      shape.push(rounded);
    }
  }
  return shape;
}

// Interleave the tile coordinates so nearby junctions usually need small index deltas.
function tileKey({ lat, lon }) {
  const y = Math.floor((lat + 90) * 1000);
  const x = Math.floor((lon + 180) * 1000);
  let key = 0;
  for (let bit = 0; bit < 19; bit++) {
    key += ((x >>> bit) & 1) * 2 ** (2 * bit) + ((y >>> bit) & 1) * 2 ** (2 * bit + 1);
  }
  return key;
}

function packRoads(junctions, edges, kept) {
  const sorted = kept.map(id => ({ ...junctions[id], id, tile: tileKey(junctions[id]) }));
  sorted.sort((a, b) => a.tile - b.tile || a.lat - b.lat || a.lon - b.lon || a.id - b.id);
  const indices = new Int32Array(junctions.length).fill(-1);
  sorted.forEach((node, index) => { indices[node.id] = index; });
  const roads = [];
  for (const edge of edges) {
    const a = indices[edge.a];
    const b = indices[edge.b];
    if (a < 0 || b < 0) continue;
    const flipped = a > b;
    const { directions, road, speed } = edge.way;
    const path = flipped ? [...edge.points].reverse() : edge.points;
    let metres = 0;
    for (let i = 1; i < path.length; i++) metres += distanceM(path[i - 1], path[i]);
    roads.push({
      a: Math.min(a, b), b: Math.max(a, b), flipped, old: edge.index,
      directions: flipped ? ((directions & 1) << 1) | (directions >> 1) : directions,
      road, speed, decimetres: Math.max(1, Math.round(metres * 10)), shape: keepShape(path).slice(1, -1),
    });
  }
  roads.sort((a, b) => a.a - b.a || a.b - b.b || a.old - b.old);
  const arcs = new Int32Array(edges.length * 2).fill(-1);
  for (const [index, edge] of roads.entries()) {
    const parity = Number(edge.flipped);
    if (edge.directions & 1) arcs[edge.old * 2 + parity] = index * 2;
    if (edge.directions & 2) arcs[edge.old * 2 + (1 - parity)] = index * 2 + 1;
  }
  const nodes = sorted.map(({ lat, lon, control }) => ({ lat: Math.round(lat * SCALE), lon: Math.round(lon * SCALE), control }));
  return { nodes, roads, arcs };
}

function restrictionKinds(tags) {
  const modes = ['restriction:motorcar', 'restriction:motor_vehicle', 'restriction:vehicle', 'restriction'];
  const base = modes.find(key => tags[key]);
  const conditional = modes.find(key => tags[key + ':conditional']);
  const values = [tags[base] ?? '', tags[conditional + ':conditional'] ?? ''];
  return [...new Set(values.flatMap(value => value.split(/;\s*(?=(?:no|only|none)(?:_|\s*@))/)
    .map(clause => clause.trim().split(/\s*@\s*/, 2))
    .filter(([, condition]) => !/^\(?\s*(hgv|bus|psv)\s*\)?$/.test(condition ?? ''))
    .map(([kind]) => kind.trim()).filter(kind => /^(no|only)_\w+$/.test(kind))))];
}

const arcStart = (edge, direction) => direction ? edge.b : edge.a;
const arcEnd = (edge, direction) => direction ? edge.a : edge.b;
const arcId = (edge, direction) => edge.index * 2 + direction;

function wayArcs(way, directionMask = 3) {
  return way.edges.flatMap(edge => [0, 1].filter(direction => directionMask & (1 << direction))
    .map(direction => ({ edge, direction })));
}

function pathsThroughWays(start, via, exits) {
  const paths = [];
  const walk = (node, member, path) => {
    if (member === via.length) {
      for (const exit of exits.get(node) ?? []) paths.push([...path, exit]);
      return;
    }
    const way = via[member];
    const closed = way.ids[0] === way.ids.at(-1);
    const size = way.edges.length;
    for (const { edge, direction } of wayArcs(way)) {
      if (arcStart(edge, direction) !== node) continue;
      const along = [...path];
      let i = edge.order;
      let at = node;
      for (let count = 0; count < size; count++) {
        const next = way.edges[i];
        if (count && arcStart(next, direction) !== at) break;
        at = arcEnd(next, direction);
        along.push(arcId(next, direction));
        walk(at, member + 1, along);
        i += direction ? -1 : 1;
        if (i < 0 || i >= size) {
          if (!closed) break;
          i = (i + size) % size;
        }
      }
    }
  };
  walk(start, 0, []);
  return paths;
}

function restrictionGroups(restriction, ways, nodes, arcs) {
  const { tags, members = [] } = restriction;
  if (/(^|[;,\s])(motorcar|motor_vehicle)(?=$|[;,\s])/.test(tags.except ?? '')) return 'carExcepted';
  const kinds = restrictionKinds(tags);
  if (!kinds.length) {
    return Object.keys(tags).some(key => /^restriction:(hgv|bus|psv)(:|$)/.test(key))
      || /@\s*\(?\s*(hgv|bus|psv)\s*\)?\s*$/.test(tags['restriction:conditional'] ?? '')
      ? 'hgvOrBusOnly' : 'unsupportedTag';
  }
  const from = members.filter(m => m.role === 'from' && m.type === 'way');
  const to = members.filter(m => m.role === 'to' && m.type === 'way');
  const via = members.filter(m => m.role === 'via');
  if (!from.length || !to.length || !via.length) return 'missingMember';
  const viaNode = via.length === 1 && via[0].type === 'node';
  if (!viaNode && via.some(m => m.type !== 'way')) return 'unsupportedVia';
  const middle = viaNode ? [] : via.map(m => ways.get(m.ref));

  const arrives = from.flatMap(m => {
    const way = ways.get(m.ref);
    return way ? wayArcs(way, way.directions) : [];
  });
  if (!arrives.length) return 'missingRoad';
  const junction = viaNode ? nodes.get(via[0].ref)?.junction : undefined;
  if (viaNode && !(junction >= 0)) return 'missingJunction';
  const exits = new Map();
  const hasTo = to.some(m => ways.has(m.ref));
  // The rest of an only-turn may use a road that is not in the map. Nothing else may be driven, so it stops there.
  const cutShort = !viaNode && (!hasTo || middle.some(way => !way));
  if (cutShort && !kinds.some(kind => kind.startsWith('only_'))) return 'missingRoad';
  for (const member of to) {
    const way = ways.get(member.ref);
    if (!way) continue;
    for (const { edge, direction } of wayArcs(way)) {
      const start = arcStart(edge, direction);
      if (!exits.has(start)) exits.set(start, []);
      exits.get(start).push(arcId(edge, direction));
    }
  }

  const groups = [];
  let matched = false;
  for (const { edge, direction } of arrives) {
    const start = arcEnd(edge, direction);
    if (viaNode && start !== junction) continue;
    const fromArc = arcId(edge, direction);
    if (cutShort) {
      if (middle[0] && !wayArcs(middle[0]).some(arc => arcStart(arc.edge, arc.direction) === start)) continue;
      matched = true;
      if (arcs[fromArc] >= 0) groups.push({ from: arcs[fromArc], only: true, paths: [{ next: [], blocked: true }] });
      continue;
    }
    const paths = viaNode ? (exits.get(start) ?? []).map(arc => [arc]) : pathsThroughWays(start, middle, exits);
    if (!paths.length && (!viaNode || hasTo)) continue;
    matched = true;
    if (arcs[fromArc] < 0) continue;
    for (const kind of kinds) {
      const only = kind.startsWith('only_');
      let options = paths;
      if (viaNode && from.some(m => to.some(t => t.ref === m.ref))) {
        if (kind.endsWith('_u_turn')) options = options.filter(([arc]) => arc === (fromArc ^ 1));
        if (kind.endsWith('_straight_on')) options = options.filter(([arc]) => arc !== (fromArc ^ 1));
      }
      const encoded = [];
      const seen = new Set();
      for (const path of options) {
        const next = [];
        for (const arc of path) {
          if (arcs[arc] < 0) break;
          next.push(arcs[arc]);
        }
        const blocked = next.length !== path.length;
        const key = Number(blocked) + ':' + next.join(',');
        if ((!blocked || only) && !seen.has(key)) {
          encoded.push({ next, blocked });
          seen.add(key);
        }
      }
      if (only && (!hasTo || (paths.length && !options.length))) encoded.push({ next: [], blocked: true });
      if (encoded.length) groups.push({ from: arcs[fromArc], only, paths: encoded });
    }
  }
  if (groups.length) return groups;
  return matched ? 'outsideOrIllegalDirection' : 'unconnectedMembers';
}

class RoadWriter {
  bytes = [];

  uint(n) {
    if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new Error('Road map value is out of range.');
    while (n >= 128) {
      this.bytes.push(n % 128 + 128);
      n = Math.floor(n / 128);
    }
    this.bytes.push(n);
  }

  point(point, previous) {
    const signed = n => n < 0 ? -2 * n - 1 : 2 * n;
    this.uint(signed(point.lat - previous.lat) * 4 + point.control);
    this.uint(signed(point.lon - previous.lon));
  }
}

function encodeRoads(header, nodes, roads, turns) {
  const writer = new RoadWriter();
  for (const [i, node] of nodes.entries()) writer.point(node, nodes[i - 1] ?? ENDPOINT);
  let previous = 0;
  for (const { a, b, road, speed, directions, decimetres, shape } of roads) {
    writer.uint(a - previous);
    writer.uint(b - a);
    writer.uint(road * 8 + (speed ? 4 : 0) + directions);
    if (speed) writer.uint(speed);
    writer.uint(decimetres);
    writer.uint(shape.length);
    for (const [i, point] of shape.entries()) writer.point(point, shape[i - 1] ?? nodes[a]);
    previous = a;
  }
  for (const turn of turns) {
    writer.uint(turn.from * 2 + Number(turn.only));
    writer.uint(turn.paths.length);
    for (const { next, blocked } of turn.paths) {
      writer.uint(next.length * 2 + Number(blocked));
      for (const arc of next) writer.uint(arc);
    }
  }
  const json = Buffer.from(JSON.stringify(header));
  const size = Buffer.alloc(4);
  size.writeUInt32LE(json.length);
  return Buffer.concat([size, json, Uint8Array.from(writer.bytes)]);
}

/** The same roads without the local streets that have no mapped point inside `box`. A street in the middle of an only-turn stays: without it nobody
 *  could tell at which end of the road before it the rule holds. */
export function mainRoadsBeyond(osm, [south, west, north, east] = BOX) {
  const near = new Set(osm.elements.filter(({ type, lat, lon }) => type === 'node' && lat > south && lat < north && lon > west && lon < east).map(({ id }) => id));
  const middle = new Set(osm.elements.filter(({ type, tags }) => type === 'relation' && Object.values(tags ?? {}).some(value => value.startsWith('only_')))
    .flatMap(({ members = [] }) => members.filter(({ type, role }) => type === 'way' && role === 'via').map(({ ref }) => ref)));
  const elements = osm.elements.filter(({ type, id, tags, nodes }) => type !== 'way' || !LOCAL.has(tags?.highway) || middle.has(id) || nodes.some(node => near.has(node)));
  const used = new Set(elements.flatMap(({ type, nodes }) => type === 'way' ? nodes : []));
  return { ...osm, elements: elements.filter(({ type, id }) => type !== 'node' || used.has(id)) };
}

export function buildRoads(osm, box = BOX) {
  const stats = {
    waysSkipped: { accessOrClass: 0, reversible: 0, conditionalClosure: 0 },
    conditionalDirections: { narrowed: 0, dropped: 0 },
    dropped: { junctions: 0, edges: 0, directedEdges: 0 },
    restrictionsKept: 0,
    restrictionsSkipped: {},
  };
  const { nodes, ways, restrictions } = readOsm(osm, stats);
  const original = splitWays(nodes, ways);
  const kept = largestComponent(original.junctions);
  const packed = packRoads(original.junctions, original.edges, kept);
  if (!packed.roads.length) throw new Error('No connected roads in the Overpass response. Check the query and input.');
  stats.dropped.junctions = original.junctions.length - kept.length;
  stats.dropped.edges = original.edges.length - packed.roads.length;
  stats.dropped.directedEdges = original.junctions.reduce((sum, node) => sum + node.out.length, 0)
    - packed.roads.reduce((sum, edge) => sum + (edge.directions === 3 ? 2 : 1), 0);

  const turns = [];
  for (const restriction of restrictions) {
    const groups = restrictionGroups(restriction, ways, nodes, packed.arcs);
    if (typeof groups === 'string') stats.restrictionsSkipped[groups] = (stats.restrictionsSkipped[groups] ?? 0) + 1;
    else {
      stats.restrictionsKept++;
      turns.push(...groups);
    }
  }
  const { nodes: junctions, roads } = packed;
  const header = {
    v: ROAD_FORMAT.version, model: DRIVING_MODEL.version, source: ROAD_FORMAT.source,
    osmBase: osm.osm3s.timestamp_osm_base, box,
    counts: { nodes: junctions.length, edges: roads.length,
      points: roads.reduce((sum, edge) => sum + edge.shape.length, 0), turns: turns.length },
  };
  const bytes = encodeRoads(header, junctions, roads, turns);
  const gzip = gzipSync(bytes, { level: 9 });
  if (gzip.length > MAX_BYTES) throw new Error(`Road map is ${gzip.length} bytes. Reduce coverage to stay under ${MAX_BYTES} bytes.`);
  return { header, stats, bytes, gzip };
}

function main() {
  const started = performance.now();
  const { values: { osm, out, wide } } = parseArgs({ options: { osm: { type: 'string' }, out: { type: 'string' }, wide: { type: 'boolean' } } });
  if (!osm || !out) throw new Error('Usage: node scripts/build-roads.mjs --osm <overpass.json> --out public/data/roads.dat, or --wide --out public/data/roads-wide.dat');
  const roads = JSON.parse(readFileSync(osm, 'utf8'));
  const { header, stats, bytes, gzip } = wide ? buildRoads(mainRoadsBeyond(roads), WIDE) : buildRoads(roads);
  writeFileSync(out, gzip);
  console.log(JSON.stringify({ ...header, ...stats, rawBytes: bytes.length, gzipBytes: gzip.length,
    seconds: Number(((performance.now() - started) / 1000).toFixed(3)) }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
