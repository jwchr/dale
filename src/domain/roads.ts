import { distanceM } from './direction.ts';

export const DRIVING_MODEL = {
  version: 1,
  // Order is part of the road file format.
  classes: [
    { highway: 'motorway', mph: 55, factor: 1, stop: false },
    { highway: 'motorway_link', mph: 30, factor: 0.8, stop: false },
    { highway: 'trunk', mph: 45, factor: 0.9, stop: true },
    { highway: 'trunk_link', mph: 30, factor: 0.8, stop: false },
    { highway: 'primary', mph: 35, factor: 0.85, stop: true },
    { highway: 'primary_link', mph: 25, factor: 0.8, stop: true },
    { highway: 'secondary', mph: 30, factor: 0.85, stop: true },
    { highway: 'secondary_link', mph: 25, factor: 0.8, stop: true },
    { highway: 'tertiary', mph: 30, factor: 0.8, stop: true },
    { highway: 'tertiary_link', mph: 25, factor: 0.8, stop: true },
    { highway: 'unclassified', mph: 25, factor: 0.8, stop: true },
    { highway: 'residential', mph: 25, factor: 0.8, stop: true },
    { highway: 'living_street', mph: 10, factor: 0.8, stop: true },
  ],
  /** No road near here is posted higher; a faster speed is a typing mistake or a damaged file. */
  maxMph: 75,
  signalSeconds: 12,
  stopSeconds: 6,
  turnDegrees: 45,
  turnSeconds: 4,
} as const;

export const ROAD_FORMAT = {
  version: 1,
  source: '© OpenStreetMap contributors, ODbL 1.0',
  coordinateScale: 1_000_000,
} as const;

export type RoadPoint = { readonly lat: number; readonly lon: number };
export interface RoadHeader {
  readonly v: number;
  readonly model: number;
  readonly source: string;
  readonly osmBase: string;
  readonly box: readonly [south: number, west: number, north: number, east: number];
  readonly counts: { readonly nodes: number; readonly edges: number; readonly points: number; readonly turns: number };
}

type RoadNode = RoadPoint & { delay: number; out: number[] };
type ShapePoint = RoadPoint & { fraction: number; delay: number };
interface RoadEdge {
  readonly a: number;
  readonly b: number;
  readonly directions: number;
  readonly stop: boolean;
  readonly metres: number;
  readonly seconds: number;
  readonly shape: readonly ShapePoint[];
  readonly controls: readonly ShapePoint[];
  readonly departure: number;
  readonly arrival: number;
  readonly delay: number;
}
interface TurnPrefix {
  readonly id: number;
  readonly only: boolean;
  readonly next: Map<number, TurnPrefix>;
  end: boolean;
}
export interface RoadGraph {
  readonly header: RoadHeader;
  readonly nodes: readonly RoadNode[];
  readonly edges: readonly RoadEdge[];
  readonly turns: ReadonlyMap<number, readonly TurnPrefix[]>;
  readonly grid: ReadonlyMap<number, readonly number[]>;
}
export interface RoadSnap {
  readonly edge: number;
  readonly fraction: number;
  readonly metres: number;
}
type MatchedRoad = RoadSnap & { heading: number };
export interface Drive {
  readonly seconds: number;
  readonly metres: number;
}

export interface DriveOptions {
  readonly heading?: number;
  readonly maxSeconds?: number;
  /** A place with no road at hand, such as the back of a parking lot, is taken to the nearest road a car can stop on within this many meters,
   *  and the way to it is counted. */
  readonly reachM?: number;
}

const MPH_TO_MPS = 0.44704;
const SNAP_M = 60;
// Two roads this close to equally near cannot be told apart by phone GPS.
const UNSURE_M = 10;
const MAX_STARTS = 8;
// Off the map's roads a car crosses parking lots and side streets: about this much longer than a straight line, at about 15 mph.
const OFF_ROAD_FACTOR = 1.3;
const OFF_ROAD_MPS = 15 * MPH_TO_MPS;
// Roads that cross the edge of the map reach about 0.03 degrees past it.
const BOX_MARGIN = 0.1;
// The map is one region. A damaged box could be wide enough for one road to fill the grid and freeze the phone.
const MAX_BOX_DEGREES = 2;
const METRES_PER_DEGREE = Math.PI * 6_371_000 / 180;
const RADIANS = Math.PI / 180;
const CELL_DEGREES = 0.001;
const cell = (degrees: number) => Math.floor(degrees / CELL_DEGREES);
const GRID_WIDTH = 360_003;
const GRID_WEST = 180_001;
const GRID_SOUTH = 90_001;
const cellKey = (x: number, y: number) => (y + GRID_SOUTH) * GRID_WIDTH + x + GRID_WEST;

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error('Invalid road map');
}

function readHeader(bytes: Uint8Array): RoadHeader {
  let header: RoadHeader;
  try {
    header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('Invalid road map');
  }
  requireValid(header && Object.keys(header).length === 6 && header.v === ROAD_FORMAT.version && header.model === DRIVING_MODEL.version
    && header.source === ROAD_FORMAT.source && typeof header.osmBase === 'string'
    && Number.isFinite(Date.parse(header.osmBase)));
  requireValid(Array.isArray(header.box) && header.box.length === 4 && header.box.every(Number.isFinite));
  const [south, west, north, east] = header.box;
  requireValid(south > -89 && south < north && north < 89 && west > -179 && west < east && east < 179
    && north - south <= MAX_BOX_DEGREES && east - west <= MAX_BOX_DEGREES);
  const counts = header.counts;
  requireValid(counts && Object.keys(counts).length === 4 && [counts.nodes, counts.edges, counts.points, counts.turns]
    .every(n => Number.isSafeInteger(n) && n >= 0) && counts.nodes > 0 && counts.edges > 0);
  return header;
}

function bearing(a: RoadPoint, b: RoadPoint) {
  const east = (b.lon - a.lon) * Math.cos((a.lat + b.lat) * RADIANS / 2);
  return Math.atan2(east, b.lat - a.lat) / RADIANS;
}

function indexShape(grid: Map<number, number[]>, shape: readonly ShapePoint[], edge: number) {
  for (let i = 1; i < shape.length; i++) {
    const first = shape[i - 1]!;
    const second = shape[i]!;
    const [a, b] = first.lon <= second.lon ? [first, second] : [second, first];
    const latAt = (lon: number) => a.lat + (b.lat - a.lat) * ((lon - a.lon) / (b.lon - a.lon));
    for (let x = cell(a.lon); x <= cell(b.lon); x++) {
      const enter = b.lon > a.lon ? latAt(Math.max(a.lon, x * CELL_DEGREES)) : a.lat;
      const leave = b.lon > a.lon ? latAt(Math.min(b.lon, (x + 1) * CELL_DEGREES)) : b.lat;
      for (let y = cell(Math.min(enter, leave)); y <= cell(Math.max(enter, leave)); y++) {
        const key = cellKey(x, y);
        const list = grid.get(key);
        if (!list) grid.set(key, [edge]);
        else if (list[list.length - 1] !== edge) list.push(edge);
      }
    }
  }
}

const endNode = (edge: RoadEdge, arc: number) => arc % 2 ? edge.a : edge.b;
const startNode = (edge: RoadEdge, arc: number) => endNode(edge, arc ^ 1);
const canDrive = (edge: RoadEdge | undefined, arc: number) => !!edge && (edge.directions & (1 << (arc % 2))) !== 0;

class RoadReader {
  offset = 0;
  readonly bytes: Uint8Array;
  readonly box: RoadHeader['box'];
  constructor(bytes: Uint8Array, box: RoadHeader['box']) { this.bytes = bytes; this.box = box; }

  uint() {
    let value = 0;
    for (let scale = 1; scale <= 2 ** 28; scale *= 128) {
      requireValid(this.offset < this.bytes.length);
      const byte = this.bytes[this.offset++]!;
      value += (byte % 128) * scale;
      if (byte < 128) {
        requireValid(value <= 0xffffffff && (scale === 1 || byte !== 0));
        return value;
      }
    }
    throw new Error('Invalid road map');
  }

  signed() {
    const n = this.uint();
    return n % 2 ? -(n + 1) / 2 : n / 2;
  }

  point(previous: RoadPoint) {
    const value = this.uint();
    const tag = value % 4;
    const delta = Math.floor(value / 4);
    const lat = Math.round(previous.lat * ROAD_FORMAT.coordinateScale) + (delta % 2 ? -(delta + 1) / 2 : delta / 2);
    const lon = Math.round(previous.lon * ROAD_FORMAT.coordinateScale) + this.signed();
    const scale = ROAD_FORMAT.coordinateScale;
    const point = { lat: lat / scale, lon: lon / scale };
    // One damaged byte could otherwise stretch a road across the globe, and indexing it would freeze the phone.
    const [south, west, north, east] = this.box;
    requireValid(point.lat >= south - BOX_MARGIN && point.lat <= north + BOX_MARGIN
      && point.lon >= west - BOX_MARGIN && point.lon <= east + BOX_MARGIN && tag < 3);
    const delay = tag === 1 ? DRIVING_MODEL.signalSeconds : tag === 2 ? DRIVING_MODEL.stopSeconds : 0;
    return { ...point, delay };
  }
}

function readTurns(reader: RoadReader, edges: readonly RoadEdge[], count: number) {
  const turns = new Map<number, TurnPrefix[]>();
  let nextId = 0;
  for (let i = 0; i < count; i++) {
    const key = reader.uint();
    const from = Math.floor(key / 2);
    const only = key % 2 === 1;
    const edge = edges[Math.floor(from / 2)];
    const paths = reader.uint();
    requireValid(edge && canDrive(edge, from) && paths > 0 && paths <= reader.bytes.length - reader.offset);
    const newPrefix = (): TurnPrefix => ({ id: nextId++, only, next: new Map(), end: false });
    const root = newPrefix();
    const list = turns.get(from);
    if (list) list.push(root);
    else turns.set(from, [root]);
    for (let j = 0; j < paths; j++) {
      const descriptor = reader.uint();
      // An only-turn with a missing exit ends in a prefix with no allowed continuation.
      const blocked = descriptor % 2 === 1;
      const length = Math.floor(descriptor / 2);
      requireValid((blocked ? only : length > 0) && length <= reader.bytes.length - reader.offset);
      let node = endNode(edge, from);
      let prefix = root;
      for (let k = 0; k < length; k++) {
        const arc = reader.uint();
        const next = edges[Math.floor(arc / 2)];
        requireValid(next && canDrive(next, arc) && startNode(next, arc) === node);
        node = endNode(next, arc);
        let step = prefix.next.get(arc);
        if (!step) {
          step = newPrefix();
          prefix.next.set(arc, step);
        }
        prefix = step;
      }
      if (!blocked) prefix.end = true;
    }
  }
  return turns;
}

/** Parse an unzipped road file. All offsets and arc references are checked before use. */
export function parseRoads(bytes: ArrayBuffer): RoadGraph {
  requireValid(bytes.byteLength >= 4);
  const length = new DataView(bytes).getUint32(0, true);
  requireValid(length > 0 && length <= bytes.byteLength - 4);
  const header = readHeader(new Uint8Array(bytes, 4, length));
  const reader = new RoadReader(new Uint8Array(bytes, 4 + length), header.box);
  const { nodes: nodeCount, edges: edgeCount, points, turns: turnCount } = header.counts;
  requireValid(nodeCount * 2 + edgeCount * 5 + points * 2 + turnCount * 3 <= reader.bytes.length);

  const nodes: RoadNode[] = [];
  for (let i = 0; i < nodeCount; i++) {
    nodes.push({ ...reader.point(nodes[i - 1] ?? { lat: 0, lon: 0 }), out: [] });
  }
  const edges: RoadEdge[] = [];
  let a = 0;
  let remainingPoints = points;
  for (let i = 0; i < edgeCount; i++) {
    a += reader.uint();
    const b = a + reader.uint();
    const flags = reader.uint();
    const road = DRIVING_MODEL.classes[Math.floor(flags / 8)];
    const directions = flags % 4;
    const mph = flags & 4 ? reader.uint() / 100 : road?.mph;
    const metres = reader.uint() / 10;
    const internal = reader.uint();
    const start = nodes[a];
    const end = nodes[b];
    requireValid(start && end && road && directions && mph && mph <= DRIVING_MODEL.maxMph && metres > 0 && internal <= remainingPoints);
    remainingPoints -= internal;

    const shape: ShapePoint[] = [{ lat: start.lat, lon: start.lon, delay: 0, fraction: 0 }];
    for (let k = 0; k <= internal; k++) {
      const previous = shape[k]!;
      const point = k === internal ? { lat: end.lat, lon: end.lon, delay: 0 } : reader.point(previous);
      const segmentM = distanceM(previous, point);
      requireValid(Number.isFinite(segmentM) && (segmentM > 0 || internal === 0));
      shape.push({ ...point, fraction: previous.fraction + segmentM });
    }
    const simplifiedM = shape[shape.length - 1]!.fraction;
    if (simplifiedM > 0) {
      for (const point of shape) point.fraction /= simplifiedM;
    } else {
      shape[1]!.fraction = 1;
    }
    const controls = shape.filter(point => point.delay > 0);
    edges.push({
      a, b, directions, metres, shape, controls, stop: road.stop,
      seconds: metres / (mph * road.factor * MPH_TO_MPS),
      departure: bearing(shape[0]!, shape[1]!),
      arrival: bearing(shape[shape.length - 2]!, shape[shape.length - 1]!),
      delay: controls.reduce((sum, point) => sum + point.delay, 0),
    });
    if (directions & 1) start.out.push(2 * i);
    if (directions & 2) end.out.push(2 * i + 1);
  }
  requireValid(remainingPoints === 0 && nodes.every(node => node.out.length > 0));
  const turns = readTurns(reader, edges, turnCount);
  requireValid(reader.offset === reader.bytes.length);
  const grid = new Map<number, number[]>();

  for (let i = 0; i < edges.length; i++) {
    indexShape(grid, edges[i]!.shape, i);
  }
  return { header, nodes, edges, turns, grid };
}

/** Every road in reach, nearest first. */
function matchRoads(graph: RoadGraph, point: RoadPoint, maxM: number, forStop: boolean): MatchedRoad[] {
  const [south, west, north, east] = graph.header.box;
  if (!(point.lat >= south && point.lat <= north && point.lon >= west && point.lon <= east)
      || !Number.isFinite(maxM) || maxM < 0) return [];

  const cos = Math.cos(point.lat * RADIANS);
  const latRadius = maxM / METRES_PER_DEGREE;
  const lonRadius = latRadius / Math.cos(Math.min(89.9999, Math.abs(point.lat) + latRadius) * RADIANS);
  const seen = new Set<number>();
  const matches: MatchedRoad[] = [];
  const consider = (id: number) => {
    if (seen.has(id)) return;
    seen.add(id);
    const edge = graph.edges[id]!;
    if (forStop && !edge.stop) return;
    let nearest: MatchedRoad | undefined;
    for (let i = 1; i < edge.shape.length; i++) {
      const a = edge.shape[i - 1]!;
      const b = edge.shape[i]!;
      const dx = (b.lon - a.lon) * cos;
      const dy = b.lat - a.lat;
      const length = dx * dx + dy * dy;
      const along = length ? Math.max(0, Math.min(1, ((point.lon - a.lon) * cos * dx + (point.lat - a.lat) * dy) / length)) : 0;
      const projected = along === 0 ? a : along === 1 ? b
        : { lat: a.lat + along * dy, lon: a.lon + along * (b.lon - a.lon) };
      const metres = distanceM(point, projected);
      if (metres <= maxM && (!nearest || metres < nearest.metres)) {
        const fraction = along === 0 ? a.fraction : along === 1 ? b.fraction : a.fraction + along * (b.fraction - a.fraction);
        nearest = { edge: id, metres, fraction, heading: bearing(a, b) };
      }
    }
    if (nearest) matches.push(nearest);
  };
  const left = cell(point.lon - lonRadius);
  const right = cell(point.lon + lonRadius);
  const bottom = cell(point.lat - latRadius);
  const top = cell(point.lat + latRadius);
  if ((right - left + 1) * (top - bottom + 1) > graph.grid.size) {
    for (const [key, ids] of graph.grid) {
      const x = key % GRID_WIDTH - GRID_WEST;
      const y = Math.floor(key / GRID_WIDTH) - GRID_SOUTH;
      if (x >= left && x <= right && y >= bottom && y <= top) {
        for (const id of ids) consider(id);
      }
    }
  } else {
    for (let x = left; x <= right; x++) {
      for (let y = bottom; y <= top; y++) {
        for (const id of graph.grid.get(cellKey(x, y)) ?? []) consider(id);
      }
    }
  }
  return matches.sort((a, b) => a.metres - b.metres || a.edge - b.edge);
}

export function snapToRoad(graph: RoadGraph, point: RoadPoint, { maxM, forStop }: { maxM: number; forStop: boolean }): RoadSnap | undefined {
  const [snap] = matchRoads(graph, point, maxM, forStop);
  if (snap) return { edge: snap.edge, fraction: snap.fraction, metres: snap.metres };
}

interface RouteEntry extends Drive {
  readonly arc: number;
  readonly prefixes: readonly TurnPrefix[];
  readonly key?: string;
}

class RouteQueue {
  private readonly items: RouteEntry[] = [];

  push(entry: RouteEntry) {
    const { items } = this;
    let i = items.length;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (items[parent]!.seconds <= entry.seconds) break;
      items[i] = items[parent]!;
      i = parent;
    }
    items[i] = entry;
  }

  pop() {
    const { items } = this;
    const first = items[0];
    const last = items.pop();
    if (!last || !items.length) return first;
    let i = 0;
    while (2 * i + 1 < items.length) {
      const left = 2 * i + 1;
      const right = left + 1;
      const child = right < items.length && items[right]!.seconds < items[left]!.seconds ? right : left;
      if (last.seconds <= items[child]!.seconds) break;
      items[i] = items[child]!;
      i = child;
    }
    items[i] = last;
    return first;
  }
}

const angleBetween = (a: number, b: number) => Math.abs(((a - b) % 360 + 540) % 360 - 180);
const forwardFraction = (arc: number, fraction: number) => arc % 2 ? 1 - fraction : fraction;
const EMPTY_TURNS: readonly TurnPrefix[] = [];

function controlDelay(edge: RoadEdge, arc: number, start: number, end: number) {
  if (start === 0 && end === 1) return edge.delay;
  let sum = 0;
  for (const point of edge.controls) {
    const fraction = forwardFraction(arc, point.fraction);
    if (fraction > start && fraction < end) sum += point.delay;
  }
  return sum;
}

function pushTarget<T>(targets: Map<number, T[]>, key: number, target: T) {
  const list = targets.get(key);
  if (list) list.push(target);
  else targets.set(key, [target]);
}

/**
 * Driving time to each stop. When GPS cannot say which of several nearby roads the car is on,
 * each answer is the slowest of them, and a stop that one of them cannot reach has no answer.
 */
export function driveFrom(
  graph: RoadGraph,
  from: RoadPoint,
  stops: readonly (RoadPoint | undefined)[],
  opts: DriveOptions = {},
): (Drive | undefined)[] {
  const results = Array<Drive | undefined>(stops.length).fill(undefined);
  const limit = opts.maxSeconds ?? 45 * 60;
  const headingFits = (bearing: number) => !Number.isFinite(opts.heading) || angleBetween(opts.heading!, bearing) <= 90;
  let starts = carStarts(graph, from, headingFits);
  const offRoad = Array<number>(stops.length).fill(0);
  let startM = 0;
  if (!starts.length && opts.reachM) {
    starts = matchRoads(graph, from, opts.reachM, true).slice(0, 1);
    startM = starts[0]?.metres ?? 0;
  }
  if (!starts.length || starts.length > MAX_STARTS || !Number.isFinite(limit) || limit < 0) return results;

  const arcs = new Map<number, { index: number; fraction: number }[]>();
  const vertices = new Map<number, number[]>();
  let found = 0;
  for (const [index, stop] of stops.entries()) {
    const snap = stop && (matchRoads(graph, stop, SNAP_M, true)[0] ?? (opts.reachM ? matchRoads(graph, stop, opts.reachM, true)[0] : undefined));
    if (!snap) continue;
    if (snap.metres > SNAP_M) offRoad[index] = snap.metres;
    found++;
    const edge = graph.edges[snap.edge]!;
    if (snap.fraction === 0 || snap.fraction === 1) {
      pushTarget(vertices, snap.fraction === 0 ? edge.a : edge.b, index);
    } else {
      if (edge.directions & 1) pushTarget(arcs, snap.edge * 2, { index, fraction: snap.fraction });
      if (edge.directions & 2) pushTarget(arcs, snap.edge * 2 + 1, { index, fraction: 1 - snap.fraction });
    }
  }
  if (!found) return results;
  const [first, ...others] = starts.map(start => searchFrom(graph, start, { arcs, vertices, found, count: stops.length }, limit, headingFits));
  return first!.map((drive, i) => {
    const slowest = others.reduce<Drive | undefined>((so, other) => so && other[i] && (other[i]!.seconds > so.seconds ? other[i] : so), drive);
    const off = (startM + offRoad[i]!) * OFF_ROAD_FACTOR;
    const byRoad = slowest && off ? { seconds: slowest.seconds + off / OFF_ROAD_MPS, metres: slowest.metres + off } : slowest;
    // The same lot: both are off the map's roads, nearer to each other than the farther one is to its road, and those roads are no
    // farther apart than the lot is deep. The way there is straight across it, not out to the road and back (standing at a charger
    // at the back of a lot read 0.2 miles). Only then: two places on roads may be a long way round from each other however near
    // they are, as across a divided highway, and so may two lots with a river between them.
    const stop = stops[i];
    if (!stop || !slowest || !startM || !offRoad[i] || slowest.metres > startM + offRoad[i]!) return byRoad;
    const across = distanceM(from, stop) * OFF_ROAD_FACTOR;
    return across <= Math.max(startM, offRoad[i]!) * OFF_ROAD_FACTOR ? { seconds: across / OFF_ROAD_MPS, metres: across } : byRoad;
  });
}

/** The roads the car may be on: the nearest one its heading fits, and any other about as near. Roads that meet where the car is count once. */
function carStarts(graph: RoadGraph, from: RoadPoint, headingFits: (bearing: number) => boolean): MatchedRoad[] {
  const seen = new Set<number>();
  const fitting = matchRoads(graph, from, SNAP_M, false).filter(match => {
    const edge = graph.edges[match.edge]!;
    if (match.fraction === 0 || match.fraction === 1) {
      const vertex = match.fraction === 0 ? edge.a : edge.b;
      return !seen.has(vertex) && !!seen.add(vertex) && graph.nodes[vertex]!.out.some(arc => headingFits(leaves(graph, arc)));
    }
    return [0, 1].some(direction => canDrive(edge, direction) && headingFits(match.heading + direction * 180));
  });
  return fitting.filter(match => match.metres <= fitting[0]!.metres + UNSURE_M);
}

/** The bearing on which `arc` sets off. */
function leaves(graph: RoadGraph, arc: number): number {
  const edge = graph.edges[arc >> 1]!;
  return arc % 2 ? edge.arrival + 180 : edge.departure;
}

interface Targets {
  readonly arcs: ReadonlyMap<number, readonly { index: number; fraction: number }[]>;
  readonly vertices: ReadonlyMap<number, readonly number[]>;
  readonly found: number;
  readonly count: number;
}

function searchFrom(graph: RoadGraph, start: MatchedRoad, { arcs, vertices, found, count }: Targets, limit: number,
  headingFits: (bearing: number) => boolean): (Drive | undefined)[] {
  const results = Array<Drive | undefined>(count).fill(undefined);
  let pending = found;
  const queue = new RouteQueue();
  const times = new Float64Array(graph.edges.length * 2).fill(Infinity);
  const variants = new Map<string, number>();
  const remember = (index: number, seconds: number, metres: number) => {
    const previous = results[index];
    if (seconds > limit || (previous && previous.seconds <= seconds)) return;
    if (!previous) pending--;
    results[index] = { seconds, metres };
  };

  const enter = (arc: number, seconds: number, metres: number, active: readonly TurnPrefix[]) => {
    if (seconds > limit) return;
    const own = graph.turns.get(arc) ?? EMPTY_TURNS;
    let continuing: TurnPrefix[] | undefined;
    for (const prefix of active) {
      const next = prefix.next.get(arc);
      if (prefix.only ? !next : next?.end) return;
      if (next && !next.end) (continuing ??= []).push(next);
    }

    // Only a prefix inherited from earlier edges needs a separate Dijkstra label.
    if (continuing) {
      continuing.push(...own);
      continuing.sort((a, b) => a.id - b.id);
      const prefixes = continuing.filter((prefix, i) => !i || prefix !== continuing[i - 1]);
      const key = arc + ':' + prefixes.map(prefix => prefix.id).join(',');
      if (seconds >= (variants.get(key) ?? Infinity)) return;
      variants.set(key, seconds);
      queue.push({ arc, seconds, metres, prefixes, key });
    } else if (seconds < times[arc]!) {
      times[arc] = seconds;
      queue.push({ arc, seconds, metres, prefixes: own });
    }
  };

  const travel = ({ arc, seconds, metres, prefixes }: RouteEntry, offset: number) => {
    const edge = graph.edges[arc >> 1]!;
    for (const target of arcs.get(arc) ?? []) {
      if (target.fraction < offset) continue;
      const fraction = target.fraction - offset;
      remember(target.index, seconds + fraction * edge.seconds + controlDelay(edge, arc, offset, target.fraction),
        metres + fraction * edge.metres);
    }
    const endSeconds = seconds + (1 - offset) * edge.seconds + controlDelay(edge, arc, offset, 1);
    if (endSeconds > limit) return;
    const endMetres = metres + (1 - offset) * edge.metres;
    const node = graph.nodes[endNode(edge, arc)]!;
    for (const index of vertices.get(endNode(edge, arc)) ?? []) remember(index, endSeconds, endMetres);
    const arrival = arc % 2 ? edge.departure + 180 : edge.arrival;
    for (const next of node.out) {
      if (next === (arc ^ 1) && node.out.length > 1
        && !prefixes.some(prefix => prefix.only && prefix.next.has(next))) continue;
      const turn = angleBetween(arrival, leaves(graph, next)) > DRIVING_MODEL.turnDegrees ? DRIVING_MODEL.turnSeconds : 0;
      enter(next, endSeconds + node.delay + turn, endMetres, prefixes);
    }
  };

  const startingEdge = graph.edges[start.edge]!;
  if (start.fraction === 0 || start.fraction === 1) {
    const vertex = start.fraction === 0 ? startingEdge.a : startingEdge.b;
    for (const index of vertices.get(vertex) ?? []) remember(index, 0, 0);
    for (const arc of graph.nodes[vertex]!.out) {
      if (headingFits(leaves(graph, arc))) enter(arc, 0, 0, EMPTY_TURNS);
    }
  } else {
    for (const direction of [0, 1]) {
      const arc = start.edge * 2 + direction;
      if (!canDrive(startingEdge, arc)) continue;
      const offset = forwardFraction(arc, start.fraction);
      for (const target of arcs.get(arc) ?? []) {
        if (offset === target.fraction) remember(target.index, 0, 0);
      }
      if (headingFits(start.heading + direction * 180)) {
        travel({ arc, seconds: 0, metres: 0, prefixes: graph.turns.get(arc) ?? EMPTY_TURNS }, offset);
      }
    }
  }

  let current: RouteEntry | undefined;
  let settleAt = Infinity;
  while ((current = queue.pop())) {
    if (!pending && settleAt === Infinity) {
      settleAt = 0;
      for (const drive of results) settleAt = Math.max(settleAt, drive?.seconds ?? 0);
    }
    if (current.seconds >= settleAt) break;
    if (current.seconds !== (current.key ? variants.get(current.key) : times[current.arc])) continue;
    travel(current, 0);
  }
  return results;
}
