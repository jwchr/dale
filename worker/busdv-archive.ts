import { BOARD_SIGHTINGS_PER_BUNDLE } from './ghost-board-store';
import { isTroubleRoute, type BoardSighting } from './ghost-rollup';
import { validVehicleId } from '../src/domain/liveBus';
import { HISTORY_INTERVAL_MS, nextPollAt } from './history-journal';
import { NjtError, type Credentials } from './njt-client';
import { BOARD_ROWS_MAX, parsedBoardDvRows, parseSchedDepTime, rowVariant, type DvRow } from './gates';
import { reserveRequests, type RequestBudget } from './request-budget';
import type { RawResponse } from './raw-archive';
import { ARCHIVE_CONNECTIONS, ARCHIVE_START_MS, ARCHIVE_TURN_MS, inPool, looksLikeJson } from './pool';

const HOUR = 3_600_000, DAY = 24 * HOUR;
export const BUSDV_REQUEST_LIMIT = 30_000;
export const VEHICLE_MODES = ['BUS', 'NLR', 'HBLR', 'RL'] as const;
// NJ Transit's BusData guide gives the getVehicleLocations / getBusLocationsData radius in feet.
// 528,000 feet is 100 miles and reaches Cape May (about 89 miles) and High Point (about 77 miles)
// from the center. /v1/collection busDvCoverage shows whether the replies actually cover the state.
export const STATEWIDE_RADIUS = '528000';
const FEET_PER_MILE = 5280;
/** Where each vehicle call looks. BUS stays statewide. Each light rail mode is asked only around its own line, because
 *  NJ Transit answers every mode with every bus inside the radius: at rush hour on Dec 1 and 2, 2026 each light rail call
 *  was the whole statewide list again (about 8,000 rows, the same size as BUS) and ran out of the turn, "timed-out" on
 *  most polls from about 7 AM ET (status events and busDvCoverage). BUS already holds every bus statewide, so nothing is
 *  lost. Centers sit between each line's end stations; each radius reaches past both ends with a few miles to spare. */
export const VEHICLE_AREAS: Record<Mode, { lat: string; lon: string; radius: string }> = {
  BUS: { lat: '40.2', lon: '-74.6', radius: STATEWIDE_RADIUS },
  // Hudson-Bergen: Bayonne 8th Street to Tonnelle Avenue, Hoboken and West Side Avenue all within about 6 miles.
  HBLR: { lat: '40.725', lon: '-74.07', radius: String(8 * FEET_PER_MILE) },
  // Newark: Newark Penn to Grove Street (Bloomfield) and Broad Street, all within about 3 miles.
  NLR: { lat: '40.76', lon: '-74.18', radius: String(5 * FEET_PER_MILE) },
  // River Line: Trenton to Camden, each end about 14 miles from the center.
  RL: { lat: '40.08', lon: '-74.94', radius: String(18 * FEET_PER_MILE) },
};
export const BUSDV_FEEDS = ['busdv-poll', 'busdv-getLocations', 'busdv-getBusRoutes'] as const;
export const BOARD_TARGET_MS = 15 * 60_000;
/** Longer than this between two answers for one board is a gap. One answer that never came is asked again on the next poll,
 *  and is not a gap: a trip stays listed far longer than that (three boards came 11 seconds late on Dec 28, 2026). */
export const BOARD_GAP_MS = BOARD_TARGET_MS + 2 * HISTORY_INTERVAL_MS;
/** Boards waiting for one more ask. More than this are lost only in a long NJ Transit outage, and asking them all in the first
 *  good poll could overfill its bundle (BOARD_SIGHTINGS_PER_BUNDLE); the rest wait for their normal turn (Neon on #709). */
export const BOARDS_AGAIN_MAX = 4;
const TOKEN_AGE_MS = 23 * HOUR;
const BOARD_MAX_BYTES = 2 * 1024 * 1024, OTHER_MAX_BYTES = 8 * 1024 * 1024;
const ERROR_MAX_BYTES = 16 * 1024;
// Jeff, Nov 28, 2026: "just the 165 to the port authority route". A few of its trips an hour get their stop list
// (getTripStops), to see what the list adds to the board, such as ManLaneGate (meaning not checked).
export const TRIP_STOPS_ROUTE = '165', TRIP_STOPS_PER_HOUR = 4;
const TRIP_QUEUE_MAX = 20, TRIP_FIELD_MAX = 64, TRIP_QUEUE_MS = 2 * HOUR;
type Mode = typeof VEHICLE_MODES[number];
type Method = 'authenticateUser' | 'getVehicleLocations' | 'getBusDV' | 'getLocations' | 'getBusRoutes' | 'getTripStops';
type DailyMethod = 'getLocations' | 'getBusRoutes';
type DailyKey = `${DailyMethod}:${Mode}`;
export type BusDvFailureCode = 'configuration-missing' | 'token-limit' | 'access-denied' | 'rate-limited'
  | 'http-error' | 'response-too-large' | 'timed-out' | 'network-error' | 'invalid-response' | 'request-ceiling';
const CODES: readonly string[] = ['configuration-missing', 'token-limit', 'access-denied', 'rate-limited',
  'http-error', 'response-too-large', 'timed-out', 'network-error', 'invalid-response', 'request-ceiling'];
const failureCode = (error: unknown): BusDvFailureCode => error instanceof NjtError && CODES.includes(error.code)
  ? error.code as BusDvFailureCode : 'network-error';
/** Failures worth one more ask in the same poll: the network, a server error, or a call that ended early. */
const RETRY_CODES: readonly BusDvFailureCode[] = ['timed-out', 'network-error', 'http-error'];
class BusDvEmptyBody extends NjtError {
  constructor() { super('invalid-response'); }
}

export interface BusDvState {
  budget: RequestBudget; cursor: number; locations?: string[];
  /** Light rail stations from each mode's daily getLocations list (Jeff, Nov 28, 2026: "do the light rail boards"). */
  railLocations?: Partial<Record<Exclude<Mode, 'BUS'>, string[]>>;
  tried: Partial<Record<DailyKey, number>>; ok: Partial<Record<DailyKey, number>>;
  lastPollAt?: number; boardFraction: number; mints: number[]; pauseUntil?: number;
  /** Most recent full board rotation, excluding the extra PABT gate read. */
  boardRotationAt?: number;
  /** Start of the current board sweep, saved with its cursor before I/O. */
  boardSweepAt?: number;
  /** Private caller checkpoint only. Never pass this state to the raw archive or a public endpoint. */
  token?: { value: string; mintedAt: number };
  sequence: number; pending?: number | { id: number; at: number; board?: true }; reason?: string;
  /** A consumed board reservation stays recoverable until the service saves its outcome. */
  boardPendingAt?: number;
  /** Aggregate counts only (no vehicle IDs or exact positions), safe for the public status page. */
  coverage?: Partial<Record<Mode, BusDvCoverage>>;
  /** Route 165 trips seen on boards and waiting for their stop list; `seen` keeps each trip to one ask a day. */
  trips?: { queue: (TripRef & { at: number })[]; seen: Record<string, number>; hour?: number; count?: number };
  /** Boards whose last ask got no answer: each is asked once more in the next poll, not a whole rotation later. Two calls run
   *  at a time, so one bad moment can lose two boards (4:31 PM on Dec 29, 2026: one of them then waited 23 minutes). */
  boardsAgain?: string[];
  /** When Port Authority's board was last sent for the gate page. The board itself is kept under its own
   * storage key (PabtBoard), so this state stays small (Neon Nov28 j). */
  pabtAskedAt?: number;
  /** When each light rail mode last answered with the same list as BUS in the same poll (Neon Nov30 a). */
  railSame?: Partial<Record<Mode, number>>;
  /** Which light rail mode (NLR, HBLR, RL) is asked next, one a poll. */
  railTurn?: number;
}
/** Newest Port Authority board, gate fields only (no bus numbers), for the public /v1/pabt-gates page.
 * total counts every board row NJ Transit sent; truncated says some were left out to stay under the size cap. */
export interface PabtBoard { at: number; rows: PabtGateRow[]; total: number; truncated: boolean }
/** One Port Authority board row as NJ Transit sent it: route, destination, scheduled time, gate, status. */
export interface PabtGateRow { route: string; header: string; sched: string; gate: string; status: string }
/** Port Authority's board is asked again after this long: at the third 30-second poll, so about every 90 seconds even when
 * polls run a little early. That is before the live gates would ask for each route by itself (BOARD_COVERS_MS, 115
 * seconds): about 10 more boards an hour instead of a request for every route every two minutes
 * (Dec 25, 2026). A posted gate is never more than about 2 minutes old
 * (Jeff, Nov 28, 2026: "Dale served the gate himself", for the travel helper's 166 trip). */
export const PABT_GATE_MS = 80_000;
/** BusFeed uses SQLite storage. Leave room for the matching rows in the same saved value. */
export const PABT_ROWS_MAX = 3_000, PABT_BYTES_MAX = 750_000;
const PABT_FIELD_MAX = 80;
/** Gate rows from a getBusDV board. Odd or missing text becomes "", never a guess; vehicle_id is never kept.
 * A board whose rows all fail to read is undefined, so it never replaces the last good board with nothing. */
export function pabtGateRows(bytes: Uint8Array): Omit<PabtBoard, 'at'> | undefined {
  return parsedPabtGateRows(parseBytes(bytes));
}
function parsedPabtGateRows(value: unknown): Omit<PabtBoard, 'at'> | undefined {
  const boards = Array.isArray(value) ? value : [value], out: PabtGateRow[] = [];
  // Line breaks, tabs and other control characters become one space; accented letters and dashes stay.
  const text = (v: unknown) => {
    if (typeof v !== 'string') return '';
    const t = v.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/ {2,}/g, ' ').trim();
    return t.length <= PABT_FIELD_MAX ? t : '';
  };
  // Counted in UTF-8 bytes, as storage counts them, not string length (Codex, Greptile on #339).
  const encoder = new TextEncoder();
  let found = false, total = 0, bytesUsed = 2, truncated = false;
  for (const board of boards) {
    const rows = board && typeof board === 'object' ? (board as { DVTrip?: unknown }).DVTrip : undefined;
    if (!Array.isArray(rows)) continue;
    found = true;
    for (const row of rows) {
      total++;
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      const r = row as Record<string, unknown>, route = text(r.public_route), sched = text(r.sched_dep_time);
      if (!route || !sched) continue;
      const kept: PabtGateRow = { route, header: text(r.header), sched, gate: text(r.lanegate), status: text(r.departurestatus) };
      const size = encoder.encode(JSON.stringify(kept)).length + Number(out.length > 0);
      if (out.length >= PABT_ROWS_MAX || bytesUsed + size > PABT_BYTES_MAX) { truncated = true; continue; }
      out.push(kept); bytesUsed += size;
    }
  }
  if (!found || (total > 0 && out.length === 0)) return undefined;
  return { rows: out, total, truncated };
}
/** The three DVTrip fields getTripStops takes, copied exactly as the board sent them. */
export interface TripRef { timing_point_id: string; sched_dep_time: string; internal_trip_number: string }
const tripKey = (t: TripRef) => `${t.timing_point_id}|${t.sched_dep_time}|${t.internal_trip_number}`;
/** How far one mode's last good vehicle answer reached: for BUS, whether the statewide radius covers the state. */
export interface BusDvCoverage {
  /** vehicles counts each VehicleID once; rows is every record sent. NJ Transit repeated some vehicles on Nov 26 to 28,
   *  sent each once from about 1:54 AM ET Nov 29, and since about 12:10 AM ET Nov 30 sends every vehicle about five times
   *  (Control Center R2 recheck, Nov 30, 2026). maxMiles is real miles, converted from the feet NJ Transit sends. */
  at: number; vehicles: number; rows?: number; maxMiles: number | null;
  /** Light rail cars in the answer: a VehicleID and a VehicleRoute that are not plain numbers. In R2 only River Line
   *  cars ("RvLN") look like that; buses have number IDs, and the few lettered bus IDs have number routes. */
  railVehicles?: number;
  /** Rounded outward to 0.1 degree (about 11 km), so no exact vehicle position is published. */
  lat: [number, number] | null; lon: [number, number] | null;
}
/** Bus boards first, then each light rail line's stations; one mode's bad list keeps its last good one. */
export function boardLocations(s: BusDvState): string[] {
  return [...new Set([...(s.locations?.length ? s.locations : ['PABT']),
    ...VEHICLE_MODES.flatMap(mode => mode === 'BUS' ? [] : s.railLocations?.[mode] ?? [])])];
}

export const newBusDvState = (): BusDvState => ({ budget: { hours: {} }, cursor: 0,
  tried: {}, ok: {}, boardFraction: 0, mints: [], sequence: 0 });
interface Request { method: Exclude<Method, 'authenticateUser'>; mode?: Mode; stop?: string; trip?: TripRef }
export interface BusDvPlan { id: number; at: number; mint: boolean; requests: Request[]; refusal?: BusDvFailureCode;
  boardBudgetPaused?: true;
  /** One call reserved, with the others before I/O, for asking a failed BUS vehicle call once more (Codex on #366). */
  retrySpare?: boolean;
  /** The boards asked once more after an ask with no answer. They are outside the rotation. */
  again?: string[] }
export interface BusDvFailure {
  feed: `busdv-${Method}` | 'busdv-poll'; code: BusDvFailureCode; at: number; mode?: Mode; stop?: string; emptyBody?: true;
}
type LocalResponse = Omit<RawResponse, 'feed'> & { feed: typeof BUSDV_FEEDS[number]; label?: Mode };
/** RawFeed integration is deliberately confined to the return boundary until its union is extended. */
export type BusDvResponse = RawResponse;
interface Entry extends Request { receivedAt: number; status: 'ok' | BusDvFailureCode; text?: string; base64?: string }
const encode = (text: string) => new TextEncoder().encode(text);

const coord = (v: unknown, lo: number, hi: number) => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) && n >= lo && n <= hi ? n : undefined;
};
function parseText(text: string | undefined): unknown {
  if (text === undefined) return;
  try { return JSON.parse(text.replace(/^\ufeff/, '')); } catch { return; }
}
function parseBytes(bytes: Uint8Array): unknown {
  try { return parseText(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)); } catch { return; }
}
export function vehicleLocationRows(bytes: Uint8Array): unknown[] | undefined {
  const value = parseBytes(bytes);
  if (Array.isArray(value)) return value;
}
export const isVehicleLocationRow = (r: unknown): r is Record<string, unknown> =>
  !!r && typeof r === 'object' && !Array.isArray(r) && ('VehicleLat' in r || 'VehicleLong' in r || 'VehicleDistanceMiles' in r);
export const locationVehicleId = (r: Record<string, unknown>) =>
  r.VehicleID === undefined || r.VehicleID === null || r.VehicleID === '' ? undefined : String(r.VehicleID);
export const locationRoute = (r: Record<string, unknown>) =>
  typeof r.VehicleRoute === 'string' || typeof r.VehicleRoute === 'number' ? String(r.VehicleRoute).trim() : '';
export const isRailLocation = (route: string, id: string) =>
  !!route && !/^\d+$/.test(route) && !/^\d+$/.test(id) && !id.startsWith('#');
export function locationFix(r: Record<string, unknown>) {
  const lat = coord(r.VehicleLat, -90, 90), lon = coord(r.VehicleLong, -180, 180);
  if (lat !== undefined && lon !== undefined && (lat !== 0 || lon !== 0)) return { lat, lon };
}
/** Counts and outward-rounded extents of a getVehicleLocations answer; undefined unless it is a JSON array. */
export function busDvCoverage(bytes: Uint8Array): Omit<BusDvCoverage, 'at'> | undefined {
  return parsedCoverage(vehicleLocationRows(bytes));
}
function parsedCoverage(value: unknown): Omit<BusDvCoverage, 'at'> | undefined {
  if (!Array.isArray(value)) return;
  const ids = new Set<string>(), rail = new Set<string>();
  let rows = 0, maxMiles: number | null = null, lat: [number, number] | null = null, lon: [number, number] | null = null;
  for (const r of value) {
    if (!isVehicleLocationRow(r)) continue;
    rows++;
    // A record with no VehicleID counts as its own vehicle, so a missing ID never hides one.
    const id = locationVehicleId(r) ?? `#${rows}`;
    ids.add(id);
    if (isRailLocation(locationRoute(r), id)) rail.add(id);
    // VehicleDistanceMiles holds feet, not miles (see STATEWIDE_RADIUS), so it is divided by 5,280 here.
    const feet = coord(r.VehicleDistanceMiles, 0, 10_000 * FEET_PER_MILE), miles = feet === undefined ? undefined : feet / FEET_PER_MILE;
    const fix = locationFix(r);
    if (miles !== undefined) maxMiles = Math.max(maxMiles ?? 0, Math.ceil(miles));
    // 0,0 is a GPS with no fix, not a place in New Jersey, so it never widens the reach (Neon Nov27 a).
    if (fix) {
      const { lat: y, lon: x } = fix;
      lat = [Math.min(lat?.[0] ?? Infinity, Math.floor(y * 10) / 10), Math.max(lat?.[1] ?? -Infinity, Math.ceil(y * 10) / 10)];
      lon = [Math.min(lon?.[0] ?? Infinity, Math.floor(x * 10) / 10), Math.max(lon?.[1] ?? -Infinity, Math.ceil(x * 10) / 10)];
    }
  }
  return { vehicles: ids.size, rows, railVehicles: rail.size, maxMiles, lat, lon };
}
/** Each record of a getVehicleLocations answer as exact JSON text; undefined unless the answer is a JSON array. */
function parsedVehicleRecords(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.map(row => JSON.stringify(row)) : undefined;
}
/** Totals for the public status page: counts and reach only, never the private state (it holds the token)
 *  and no map box, since anything public shows totals only (AGENTS.md; CodeRabbit, #324). */
export interface BusDvCoverageTotals extends Pick<BusDvCoverage, 'at' | 'vehicles' | 'maxMiles'> {
  rows?: number; railVehicles?: number;
  /** Light rail modes only. 'same-as-bus': the last answer was exactly the BUS list; 'none': no light rail car in it.
   *  Either one means Dale is not getting that line's own cars from this feed (Control Center check, Nov 30, 2026). */
  lightRail?: 'ok' | 'same-as-bus' | 'none';
}
export const busDvCoverageStatus = (state: BusDvState | undefined) => state?.coverage
  ? Object.fromEntries(Object.entries(state.coverage).filter(([, c]) => c).map(([mode, c]) => {
    const totals: BusDvCoverageTotals = { at: c!.at, vehicles: c!.vehicles, maxMiles: c!.maxMiles };
    if (c!.rows !== undefined) totals.rows = c!.rows;
    if (c!.railVehicles !== undefined) totals.railVehicles = c!.railVehicles;
    if (mode !== 'BUS' && c!.railVehicles !== undefined) totals.lightRail = state.railSame?.[mode as Mode] === c!.at ? 'same-as-bus' : c!.railVehicles ? 'ok' : 'none';
    return [mode, totals];
  })) as Partial<Record<Mode, BusDvCoverageTotals>>
  : null;

/** A bad or partially malformed list must not silently remove previously discovered boards. */
export function busDvLocationCodes(bytes: Uint8Array): string[] | undefined {
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!Array.isArray(value) || !value.length) return;
    const codes: string[] = [];
    for (const row of value) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return;
      const code: unknown = (row as Record<string, unknown>).bus_terminal_code;
      // The swagger defines a string, with no documented alphabet or length restriction.
      if (typeof code !== 'string' || !code.trim()) return;
      codes.push(code.trim());
    }
    return [...new Set(codes)].sort();
  } catch { return; }
}

/** Route 165 trips on a getBusDV board. A row missing a field, or with an odd one, is skipped, never guessed. */
export function busDvTripRefs(bytes: Uint8Array, route = TRIP_STOPS_ROUTE): TripRef[] {
  return parsedTripRefs(parseBytes(bytes), route);
}
function parsedTripRefs(value: unknown, route = TRIP_STOPS_ROUTE): TripRef[] {
  // The swagger answer is one object with a DVTrip list; an array of such objects is read the same way.
  const boards = Array.isArray(value) ? value : [value], refs: TripRef[] = [];
  const field = (v: unknown) => typeof v === 'string' && v.trim() && v.length <= TRIP_FIELD_MAX && /^[\x20-\x7e]+$/.test(v) ? v : undefined;
  for (const board of boards) {
    const rows = board && typeof board === 'object' ? (board as { DVTrip?: unknown }).DVTrip : undefined;
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      const r = row as Record<string, unknown>;
      if (typeof r.public_route !== 'string' || r.public_route.trim() !== route) continue;
      const t = field(r.timing_point_id), d = field(r.sched_dep_time), n = field(r.internal_trip_number);
      if (t && d && n) refs.push({ timing_point_id: t, sched_dep_time: d, internal_trip_number: n });
    }
  }
  return refs;
}

/** {"message":null,"DVTrip":null}: for a minute at 5:37 AM on Dec 31, 2026 every board came back like this. A terminal with no buses due has an empty list instead. */
const noBoard = (parsed: unknown) => (Array.isArray(parsed) ? parsed : [parsed]).some(board => !!board && typeof board === 'object'
  && Object.entries(board).some(([field, rows]) => /^dvtrip$/i.test(field) && rows === null));

/** Read only successful getBusDV members of the bundle that is about to be archived. */
const sightingKey = (row: BoardSighting) => JSON.stringify([row.stop, row.route, row.scheduledAt, row.bus]);
type BoardEntry = Pick<Entry, 'method' | 'status' | 'stop' | 'receivedAt' | 'text'>;
export function busDvBoardSightings(entries: BoardEntry[], noteGap?: () => void, sampled?: (stop: string, at: number) => void): BoardSighting[] {
  return parsedBoardSightings(entries, entry => parseText(entry.text), noteGap, sampled);
}
function parsedBoardSightings<T extends BoardEntry>(entries: T[], parsedFor: (entry: T) => unknown,
  noteGap?: () => void, sampled?: (stop: string, at: number) => void): BoardSighting[] {
  const sightings = new Map<string, BoardSighting>();
  for (const entry of entries) {
    if (entry.method !== 'getBusDV' || entry.status !== 'ok') continue;
    if (!entry.stop || entry.stop.length > 128 || !entry.text) { noteGap?.(); continue; }
    const parsed = parsedFor(entry);
    if (parsed === undefined) { noteGap?.(); continue; }
    let count = 0, complete = true;
    const gap = () => { complete = false; noteGap?.(); };
    const boards = Array.isArray(parsed) ? parsed : [parsed];
    if (!boards.length) gap();
    for (const board of boards) {
      if (!board || typeof board !== 'object' || Array.isArray(board)) { gap(); continue; }
      // Each member must carry its own DVTrip list. An explicit empty list is a valid empty board.
      let recognized = false;
      for (const [field, rows] of Object.entries(board)) {
        if (!/^dvtrip$/i.test(field)) continue;
        // NJ Transit gave no board. That is its silence and not Dale's loss, so the terminal only goes on waiting for an answer.
        if (rows === null) { recognized = true; complete = false; continue; }
        if (!Array.isArray(rows)) { gap(); continue; }
        recognized = true;
        count += rows.length;
        if (count > BOARD_ROWS_MAX) throw new Error('ghost-board-row-limit');
        for (const row of rows) {
          if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.public_route !== 'string') { gap(); continue; }
          const route = rowVariant(row.public_route, row.header) ?? (typeof row.public_route === 'string' ? row.public_route.trim() : row.public_route);
          if (!isTroubleRoute(route)) continue;
          const scheduledAt = parseSchedDepTime(row.sched_dep_time);
          if (scheduledAt === null) { gap(); continue; }
          const rawBus = typeof row.vehicle_id === 'string' ? row.vehicle_id.trim()
            : Number.isSafeInteger(row.vehicle_id) && row.vehicle_id > 0 ? String(row.vehicle_id) : undefined;
          const bus = validVehicleId(rawBus) && rawBus !== 'EMPTY' ? rawBus : '';
          // getBusDV supplies the queried terminal code. No dependable GTFS direction is carried by a DVTrip row.
          const sighting: BoardSighting = { stop: entry.stop, route, direction: null, scheduledAt, bus, seenAt: entry.receivedAt };
          sightings.set(sightingKey(sighting), sighting);
          if (sightings.size > BOARD_SIGHTINGS_PER_BUNDLE) throw new Error('ghost-board-bundle-limit');
        }
      }
      if (!recognized) gap();
    }
    if (complete) sampled?.(entry.stop, entry.receivedAt);
  }
  return [...sightings.values()];
}

function preserve(bytes: Uint8Array): Pick<Entry, 'text' | 'base64'> {
  // ignoreBOM retains an initial UTF-8 BOM, allowing exact byte reconstruction.
  try { return { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) }; }
  catch {
    let binary = '';
    for (let at = 0; at < bytes.length; at += 8192) binary += String.fromCharCode(...bytes.subarray(at, at + 8192));
    return { base64: btoa(binary) };
  }
}

function secretPatterns(secrets: Iterable<string>) {
  const patterns = new Set<string>();
  for (const secret of secrets) {
    if (!secret) continue;
    patterns.add(secret);
    patterns.add(encodeURIComponent(secret));
    patterns.add(JSON.stringify(secret).slice(1, -1));
  }
  return [...patterns].map(encode);
}
function containsPattern(bytes: Uint8Array, patterns: Uint8Array[]) {
  return patterns.some(needle => {
    for (let at = bytes.indexOf(needle[0]!); at >= 0 && at + needle.length <= bytes.length; at = bytes.indexOf(needle[0]!, at + 1)) {
      let i = 1;
      while (i < needle.length && bytes[at + i] === needle[i]) i++;
      if (i === needle.length) return true;
    }
    return false;
  });
}
export function containsSecret(bytes: Uint8Array, secrets: string[]): boolean {
  return containsPattern(bytes, secretPatterns(secrets));
}

/** Error envelopes are small JSON objects/strings, not legitimate board message objects or arrays. */
function errorBody(value: unknown): BusDvFailureCode | undefined {
  if (Array.isArray(value) || value === null) return;
  const row = typeof value === 'object' ? value as Record<string, unknown> : undefined;
  const message = typeof value === 'string' ? value : row
    ? [row.errorMessage, row.ErrorMessage, row.error, row.Error, row.message, row.Message].filter(v => typeof v === 'string').join(' ') : '';
  if (/rate.?limit|usage.?limit|daily.?limit|too many requests|quota|40000/i.test(message)) return 'rate-limited';
  if (/invalid\s+token|token.*expir|expir.*token|access.?denied|unauthori[sz]ed|invalid.*credential|authenticat\w*\s+fail/i.test(message)) return 'access-denied';
  // Any other filled-in error field is an unreadable answer. Only an auth message drops the token: a false
  // drop spends one of three daily mints, and the third locks BUSDV2 saving out for a day (Neon, #304).
  // An empty or null error field is not an error.
  if (row && ['errorMessage', 'ErrorMessage', 'error', 'Error'].some(key => row[key] !== undefined && row[key] !== null && row[key] !== '' && row[key] !== false)) return 'invalid-response';
}

/** Only the official BUSDV2 host and statically enumerated methods can be reached. */
async function request(method: Method, fields: Record<string, string>, maxBytes: number,
  fetchImpl: typeof fetch, timeoutMs: number) {
  const ctl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const operation = async () => {
    const body = new FormData();
    for (const [key, value] of Object.entries(fields)) body.set(key, value);
    const response = await fetchImpl(`https://pcsdata.njtransit.com/api/BUSDV2/${method}`, {
      method: 'POST', body, redirect: 'manual', cache: 'no-store', signal: ctl.signal,
    });
    if (ctl.signal.aborted) {
      void response.body?.cancel().catch(() => {});
      throw new NjtError('timed-out');
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new NjtError(response.status === 401 || response.status === 403 ? 'access-denied'
        : response.status === 429 ? 'rate-limited' : 'http-error');
    }
    if (!response.body) throw new BusDvEmptyBody();
    const reader = response.body.getReader(), chunks: Uint8Array[] = [];
    const cancel = () => { void reader.cancel().catch(() => {}); };
    ctl.signal.addEventListener('abort', cancel, { once: true });
    let size = 0;
    try {
      while (true) {
        if (ctl.signal.aborted) throw new NjtError('timed-out');
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) { cancel(); throw new NjtError('response-too-large'); }
        chunks.push(value);
      }
    } finally { ctl.signal.removeEventListener('abort', cancel); reader.releaseLock(); }
    if (ctl.signal.aborted) throw new NjtError('timed-out');
    if (!size) throw new BusDvEmptyBody();
    const bytes = new Uint8Array(size); let at = 0;
    for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
    const json = looksLikeJson(bytes);
    if (!json && size > ERROR_MAX_BYTES) throw new NjtError('invalid-response');
    const preserveEntry = json && (method === 'getVehicleLocations' || method === 'getBusDV');
    const original = preserveEntry ? preserve(bytes) : undefined;
    const parsed = original && parseText(original.text);
    const code = size <= ERROR_MAX_BYTES ? errorBody(original ? parsed : parseBytes(bytes)) : undefined;
    if (code) throw new NjtError(code);
    if (!json) throw new NjtError('invalid-response');
    return { bytes, original, parsed };
  };
  try {
    // The race also bounds injected fetches/readers that ignore AbortSignal.
    return await Promise.race([operation(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => { ctl.abort(); reject(new NjtError('timed-out')); }, timeoutMs);
    })]);
  } catch (error) {
    throw error instanceof NjtError ? error : new NjtError(ctl.signal.aborted ? 'timed-out' : 'network-error');
  } finally { clearTimeout(timer); ctl.abort(); }
}

export class BusDvArchive {
  private collecting = false;
  /** Receipt time for each board response in this poll, including readable empty boards. */
  readonly boardSamples = new Map<string, number>();
  /** Set by collect when a readable Port Authority board arrives; the service saves it under its own key. */
  pabtBoard?: PabtBoard;
  /** The same board's rows for live gates, saved with the board so a restart can restore them. */
  pabtDvRows?: { at: number; rows: DvRow[] };
  constructor(private state: BusDvState, private credentials: Credentials,
    private fetchImpl: typeof fetch = fetch, private clock = Date.now, private timeoutMs = 20_000, private indexBoards = false,
    private onBusLocations?: (rows: unknown[], at: number) => void) {}

  /** No I/O here. Persist the private state after prepare and before collect. Requests, token
   * attempts, daily retries and cursor movement are spent even if the process dies before I/O. */
  prepare(now: number): BusDvPlan | 'request-ceiling' | undefined {
    const s = this.state;
    if (!Number.isFinite(now) || now < 0 || this.collecting) return;
    if (s.lastPollAt !== undefined && now < s.lastPollAt) {
      // Re-anchor a small clock correction and wait a full interval from the corrected time.
      if (s.lastPollAt - now >= HISTORY_INTERVAL_MS) return;
      s.lastPollAt = now;
      return;
    }
    const refusal = (code: BusDvFailureCode): BusDvPlan => {
      s.reason = code;
      const id = ++s.sequence;
      s.pending = { id, at: now };
      return { id, at: now, mint: false, requests: [], refusal: code };
    };
    if (now < (s.pauseUntil ?? 0)) return refusal('rate-limited');
    if (!this.credentials.NJT_API_USERNAME?.trim() || !this.credentials.NJT_API_PASSWORD?.trim()) return refusal('configuration-missing');
    if (s.lastPollAt !== undefined && now < nextPollAt(s.lastPollAt)) return;
    const mint = !s.token || now - s.token.mintedAt >= TOKEN_AGE_MS || now < s.token.mintedAt;
    s.mints = s.mints.filter(at => at > now - DAY);
    // Three logins a day. One refused token re-logs in at once, but the last login waits an hour after
    // the one before it, so a short outage cannot spend all three in a minute (Neon DEEP Nov 26).
    if (mint && (s.mints.length >= 3 || (s.mints.length >= 2 && s.mints.some(at => now - at < HOUR)))) return refusal('token-limit');

    const hour = Math.floor(now / HOUR), oldest = Math.floor((now - DAY) / HOUR);
    for (const key of Object.keys(s.budget.hours)) if (Number(key) < oldest) delete s.budget.hours[key];
    const counts = Object.values(s.budget.hours);
    if (counts.some(n => !Number.isSafeInteger(n) || n < 0)) return s.reason = 'request-ceiling';
    const remaining = BUSDV_REQUEST_LIMIT - counts.reduce((a, b) => a + b, 0);
    // One light rail mode a poll, in turn (NLR, HBLR, RL), each about every third poll. Asked statewide, all three
    // answered with the whole BUS list (about 1.7 MB each at rush hour) and timed out (Dec 1 and 2), so each now asks
    // only around its own line (VEHICLE_AREAS). The older rule skipped only modes whose answer matched BUS exactly,
    // which stopped matching once the answers came seconds apart.
    const railModes = VEHICLE_MODES.filter(mode => mode !== 'BUS');
    const railAsk = railModes[(s.railTurn ?? 0) % railModes.length]!;
    const requests: Request[] = (['BUS', railAsk] as const).map(mode => ({ method: 'getVehicleLocations', mode }));
    for (const method of ['getLocations', 'getBusRoutes'] as const) for (const mode of VEHICLE_MODES) {
      const key: DailyKey = `${method}:${mode}`;
      if (now - (s.ok[key] ?? -Infinity) >= DAY && now - (s.tried[key] ?? -Infinity) >= HOUR) requests.push({ method, mode });
    }
    const mandatory = requests.length + Number(mint);
    if (remaining < mandatory) return s.reason = 'request-ceiling';

    // reserveRequests retains the entire oldest hour. Pace to its actual expiry, up to 25 h,
    // rather than midnight. Hold vehicles at the fastest legal cadence, hourly daily-call
    // retries, and three mints ahead of boards. The remainder determines the board share.
    const firstHour = Math.min(hour, ...Object.keys(s.budget.hours).map(Number));
    const horizon = Math.max(HISTORY_INTERVAL_MS, (firstHour + 25) * HOUR - now);
    const futureVehicles = VEHICLE_MODES.length * Math.ceil(horizon / HISTORY_INTERVAL_MS);
    const futureDaily = 2 * VEHICLE_MODES.length * Math.ceil(horizon / HOUR);
    const futureTrips = TRIP_STOPS_PER_HOUR * Math.ceil(horizon / HOUR);
    const boardShare = Math.max(0, remaining - futureVehicles - futureDaily - futureTrips - 3);
    const spacing = Math.min(45_000, Math.max(HISTORY_INTERVAL_MS, now - (s.lastPollAt ?? now - HISTORY_INTERVAL_MS)));
    const credit = boardShare * spacing / horizon + s.boardFraction;
    const locations = boardLocations(s);
    // A due Port Authority board keeps its slot ahead of the rotation and is sent first (Neon Nov28 j; Codex, Greptile on #339).
    const pabtDue = now - (s.pabtAskedAt ?? -Infinity) >= PABT_GATE_MS;
    const boardCount = Math.max(0, Math.min(locations.length, Math.ceil(locations.length * spacing / BOARD_TARGET_MS),
      Math.floor(credit), remaining - mandatory - Number(pabtDue)));
    // Older indexed cursors have no sweep start and cannot attest to a full pass.
    const cursor = this.indexBoards && s.boardSweepAt === undefined ? 0 : s.cursor % locations.length;
    for (let n = 0; n < boardCount; n++) requests.push({ method: 'getBusDV', stop: locations[(cursor + n) % locations.length]! });
    // Port Authority's gate page needs a fresh board; ask it on top of the rotation when it is due (PABT_GATE_MS).
    // Boards keep their order through the stable sort below, so putting it first sends it before the rotation.
    const pabtAt = requests.findIndex(r => r.method === 'getBusDV' && r.stop === 'PABT');
    if (pabtDue && pabtAt >= 0) requests.unshift(...requests.splice(pabtAt, 1));
    // The extra ask also leaves the calls reserved for later polls untouched (Greptile on #339).
    else if (pabtDue && remaining - mandatory - boardCount >= 1 && boardShare - boardCount >= 1) requests.unshift({ method: 'getBusDV', stop: 'PABT' });
    const boards = requests.filter(r => r.method === 'getBusDV').length;
    const waiting = (s.boardsAgain ?? []).filter(stop => !requests.some(r => r.stop === stop));
    const again = waiting.splice(0, Math.max(0, Math.floor(Math.min(remaining - mandatory, boardShare) - boards)));
    for (const stop of again) requests.push({ method: 'getBusDV', stop });
    const boardsAsked = boards + again.length;
    // One route 165 stop list a poll, at most four an hour, only in room left after vehicles, daily calls and boards,
    // both this poll's and the ones reserved until the budget horizon (Neon Nov28 d).
    const trips = s.trips ??= { queue: [], seen: {} };
    trips.queue = trips.queue.filter(q => q.at <= now && now - q.at < TRIP_QUEUE_MS);
    for (const [key, at] of Object.entries(trips.seen)) if (!(at <= now && now - at < DAY)) delete trips.seen[key];
    if (trips.hour !== hour) { trips.hour = hour; trips.count = 0; }
    const trip = trips.queue[0];
    if (trip && (trips.count ?? 0) < TRIP_STOPS_PER_HOUR && remaining - mandatory - boardsAsked >= 1
      && remaining - futureVehicles - futureDaily - 3 - boardsAsked >= 1) {
      requests.push({ method: 'getTripStops', trip: { timing_point_id: trip.timing_point_id,
        sched_dep_time: trip.sched_dep_time, internal_trip_number: trip.internal_trip_number } });
    }
    // Send order: bus vehicles, daily calls, boards, the route 165 stop list, then the light rail vehicle calls. On Nov 30, 2026
    // the answers grew to about 1.3 MB each at midday (every vehicle sent about five times since about 12:10 AM ET), so with two connections
    // the four vehicle calls used up the 12 s start window and no board was ever sent. The HBLR and NLR modes have
    // answered with the BUS list since at least Nov 28, and no HBLR or NLR car was ever saved from this feed; the River Line
    // mode does hold River Line cars, but BUS holds them too (Control Center R2 check, Nov 30). Light rail goes last.
    const rank = (r: Request) => r.method === 'getVehicleLocations' ? (r.mode === 'BUS' ? 0 : 3)
      : r.method === 'getBusDV' || r.method === 'getTripStops' ? 2 : 1;
    requests.sort((a, b) => rank(a) - rank(b));
    // The existing helper has a fixed 40,000 ceiling; the stricter check above is local.
    if (!reserveRequests(s.budget, requests.length + Number(mint), now)) return s.reason = 'request-ceiling';
    // The BUS vehicle retry's call is reserved here, so it is in the state saved before any request is sent and a restart
    // mid-poll cannot leave it uncounted (Codex on #366). An unused spare is given back after the poll.
    const retrySpare = requests.some(r => r.method === 'getVehicleLocations' && r.mode === 'BUS')
      && reserveRequests(s.budget, 1, now, BUSDV_REQUEST_LIMIT);
    s.boardFraction = credit - Math.floor(credit);
    // One without room in the budget waits for a later poll, unless its own turn comes first (CodeRabbit, Dec 29).
    if (waiting.length) s.boardsAgain = waiting; else delete s.boardsAgain;
    // Only once the requests are reserved, so a refused poll does not delay the next board (Neon Nov28 j).
    if (requests.some(r => r.method === 'getBusDV' && r.stop === 'PABT')) s.pabtAskedAt = now;
    s.cursor = (cursor + boardCount) % locations.length;
    if (this.indexBoards) {
      if (s.boardSweepAt === undefined) {
        s.boardSweepAt = s.boardRotationAt ?? s.lastPollAt ?? now;
        delete s.boardRotationAt;
      }
      if (s.locations?.length && cursor + boardCount >= locations.length) {
        s.boardRotationAt = now;
        s.boardSweepAt = now;
      }
    }
    s.lastPollAt = now;
    if (requests.some(r => r.method === 'getTripStops')) {
      // Spent before I/O like every other request: a trip is asked once, even if the answer fails.
      const ref = trips.queue.shift()!;
      trips.seen[tripKey(ref)] = now;
      trips.count = (trips.count ?? 0) + 1;
    }
    s.railTurn = ((s.railTurn ?? 0) + 1) % railModes.length;
    if (mint) s.mints.push(now);
    for (const r of requests) if (r.method === 'getLocations' || r.method === 'getBusRoutes') s.tried[`${r.method}:${r.mode!}`] = now;
    const id = ++s.sequence;
    s.pending = { id, at: now, ...(boardsAsked ? { board: true } : {}) };
    return { id, at: now, mint, requests, ...(again.length ? { again } : {}), ...(retrySpare ? { retrySpare: true } : {}),
      ...(!boardsAsked && boardShare === 0 ? { boardBudgetPaused: true } : {}) };
  }

  /** New route 165 trips wait for a stop list ask; one already asked today, or a full queue, adds nothing. */
  private queueTrips(refs: TripRef[], at: number) {
    const trips = this.state.trips ??= { queue: [], seen: {} };
    const known = new Set([...Object.keys(trips.seen), ...trips.queue.map(tripKey)]);
    for (const ref of refs) {
      if (trips.queue.length >= TRIP_QUEUE_MAX) return;
      const key = tripKey(ref);
      if (!known.has(key)) { known.add(key); trips.queue.push({ ...ref, at }); }
    }
  }

  async collect(plan: BusDvPlan): Promise<{ responses: BusDvResponse[]; failures: BusDvFailure[]; secrets: string[] }> {
    const s = this.state, responses: LocalResponse[] = [], failures: BusDvFailure[] = [], entries: Entry[] = [];
    const parsedEntries = new Map<Entry, unknown>();
    const secrets = new Set([this.credentials.NJT_API_USERNAME, this.credentials.NJT_API_PASSWORD, s.token?.value ?? ''].filter(Boolean));
    const finish = () => ({ responses: responses as unknown as BusDvResponse[], failures, secrets: [...secrets] });
    const fail = (r: Request | undefined, code: BusDvFailureCode, updateState = true, emptyBody = false) => {
      failures.push({ feed: r ? `busdv-${r.method}` : 'busdv-poll', code, at: this.clock(),
        ...(r?.mode ? { mode: r.mode } : {}), ...(r?.stop ? { stop: r.stop } : {}), ...(emptyBody ? { emptyBody: true } : {}) });
      if (r) entries.push({ ...r, receivedAt: this.clock(), status: code });
      if (updateState && code === 'access-denied') delete s.token;
      if (updateState && code === 'rate-limited') s.pauseUntil = Math.max(s.pauseUntil ?? 0, this.clock() + HOUR);
    };
    if (typeof s.pending !== 'object' || s.pending?.id !== plan.id || this.collecting) { fail(undefined, 'invalid-response'); return finish(); }
    if (s.pending.board) s.boardPendingAt = s.pending.at;
    delete s.pending;
    if (plan.refusal) { fail(undefined, plan.refusal, false); return finish(); }
    if (this.clock() < (s.pauseUntil ?? 0)) { fail(undefined, 'rate-limited', false); return finish(); }
    this.collecting = true;
    const started = this.clock();
    const roster = this.indexBoards && plan.requests.some(request => request.method === 'getLocations') ? boardLocations(s) : undefined;
    const unsentAgain: string[] = [], lost: string[] = [];
    let unstarted: string | undefined, notSent = 0, spare = plan.retrySpare === true;
    try {
      let authFailure: BusDvFailureCode | undefined;
      if (plan.mint) {
        delete s.token;
        try {
          const { bytes } = await request('authenticateUser', { username: this.credentials.NJT_API_USERNAME,
            password: this.credentials.NJT_API_PASSWORD }, ERROR_MAX_BYTES, this.fetchImpl, this.timeoutMs);
          let value: { Authenticated?: unknown; UserToken?: unknown };
          try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
          catch { throw new NjtError('invalid-response'); }
          if (!value || String(value.Authenticated).toLowerCase() !== 'true') throw new NjtError('access-denied');
          if (typeof value.UserToken !== 'string' || !value.UserToken.trim()) throw new NjtError('invalid-response');
          s.token = { value: value.UserToken, mintedAt: this.clock() };
          secrets.add(value.UserToken);
        } catch (error) { authFailure = failureCode(error); fail(undefined, authFailure); }
      }
      const token = s.token?.value;
      // Credentials are fixed for this turn, including the prior token if a mint replaced it.
      let patterns: Uint8Array[] | undefined;
      const containsEcho = (bytes: Uint8Array) => containsPattern(bytes, patterns ??= secretPatterns(secrets));
      if (!token && !authFailure) authFailure = 'access-denied';
      // All data calls use the same captured token. In-flight siblings still finish on a refusal;
      // only a failed BUS vehicle call is asked again inside this poll (below), and a rate limit blocks every
      // subsequent poll for 1 h.
      // Two at a time: RailData takes two more, leaving rail GTFS-RT and R2 the rest of the Worker's 6.
      await inPool(plan.requests, ARCHIVE_CONNECTIONS, async r => {
        if (authFailure || !token) { notSent++; fail(r, authFailure ?? 'access-denied'); return; }
        // A rate limit from a sibling stops the rest of this poll too (Neon, #304).
        if (this.clock() < (s.pauseUntil ?? 0)) { notSent++; fail(r, 'rate-limited', false); return; }
        // The live bus poll waits for this turn, so a slow NJ Transit answer cannot hold it (Neon, #304):
        // nothing starts after ARCHIVE_START_MS, and nothing runs past ARCHIVE_TURN_MS.
        let elapsed = this.clock() - started;
        if (elapsed >= ARCHIVE_START_MS) {
          // A board that never started is asked first next poll instead of waiting a full rotation.
          // A gate board that never started is due again next poll, so the gate page never waits 2 more minutes (Codex, Greptile on #339).
          if (r.method === 'getBusDV' && r.stop === 'PABT') delete s.pabtAskedAt;
          else if (r.method === 'getBusDV' && plan.again?.includes(r.stop!)) unsentAgain.push(r.stop!);
          else if (r.method === 'getBusDV' && unstarted === undefined) unstarted = r.stop;
          notSent++; fail(r, 'timed-out', false); return;
        }
        // A failed BUS vehicle call is asked once more in the same poll while the start window is still open, so one
        // NJ Transit hiccup does not leave a 30 s hole in the statewide bus record (Jeff via the Control Center, Dec 2,
        // 2026). Only short, plain failures qualify; a refusal, a rate limit or a bad answer is never asked again, and
        // the retry uses the one call prepare() reserved for it. Both answers stay in the bundle.
        for (let attempt = 1; ; attempt++) {
          const fields: Record<string, string> = { token };
          if (r.mode) fields.mode = r.mode;
          if (r.method === 'getVehicleLocations') Object.assign(fields, VEHICLE_AREAS[r.mode!]);
          // Blank means all; not checked against a live answer.
          if (r.method === 'getBusDV') Object.assign(fields, { stop: r.stop!, direction: '', route: '', IP: '', minutesRequested: '', maxVariants: '', sortMode: '' });
          if (r.method === 'getTripStops') Object.assign(fields, r.trip!);
          try {
            const { bytes, original, parsed } = await request(r.method, fields, r.method === 'getBusDV' || r.method === 'getTripStops' ? BOARD_MAX_BYTES : OTHER_MAX_BYTES,
              this.fetchImpl, Math.min(this.timeoutMs, ARCHIVE_TURN_MS - elapsed));
            if (containsEcho(bytes)) throw new NjtError('invalid-response');
            const receivedAt = this.clock();
            if (r.method === 'getLocations' || r.method === 'getBusRoutes') {
              const response: LocalResponse = { feed: `busdv-${r.method}`, label: r.mode!, bytes, receivedAt };
              responses.push(response);
              let valid = true;
              if (r.method === 'getLocations') {
                const codes = busDvLocationCodes(bytes), mode = r.mode!;
                if (!codes) {
                  valid = false;
                  failures.push({ feed: 'busdv-getLocations', mode, code: 'invalid-response', at: receivedAt });
                } else if (mode === 'BUS') s.locations = codes;
                else (s.railLocations ??= {})[mode] = codes;
              }
              // Done only once the raw archive has the answer, so one it could not take is asked again in an
              // hour (CodeRabbit, #324; see RawResponse.onAccepted).
              const step = `${r.method}:${r.mode!}` as const;
              if (valid) response.onAccepted = () => { s.ok[step] = receivedAt; };
            } else {
              const entry: Entry = { ...r, receivedAt, status: 'ok', ...(original ?? preserve(bytes)) };
              entries.push(entry);
              if (r.method === 'getVehicleLocations' || (this.indexBoards && r.method === 'getBusDV')) parsedEntries.set(entry, parsed);
              if (r.method === 'getBusDV') this.queueTrips(parsedTripRefs(parsed), receivedAt);
              if (r.method === 'getBusDV' && !plan.again?.includes(r.stop!) && r.stop !== 'PABT' && noBoard(parsed)) lost.push(r.stop!);
              if (r.method === 'getBusDV' && r.stop === 'PABT') {
                const board = parsedPabtGateRows(parsed); if (board) this.pabtBoard = { at: receivedAt, ...board };
                const rows = parsedBoardDvRows(parsed); if (rows) this.pabtDvRows = { at: receivedAt, rows };
              }
              const coverage = r.method === 'getVehicleLocations' ? parsedCoverage(parsed) : undefined;
              if (coverage) (s.coverage ??= {})[r.mode!] = { at: receivedAt, ...coverage };
              if (coverage && r.mode === 'BUS' && Array.isArray(parsed)) {
                try { this.onBusLocations?.(parsed, receivedAt); } catch { /* Derived stats cannot interrupt raw collection. */ }
              }
            }
            return;
          } catch (error) {
            const code = failureCode(error), empty = error instanceof BusDvEmptyBody;
            fail(r, code, true, empty);
            // Port Authority's board is due again within 80 seconds anyway, so it never takes another board's place here,
            // and nothing is added to the first poll after a rate limit (Neon on #694).
            if (r.method === 'getBusDV' && !plan.again?.includes(r.stop!) && r.stop !== 'PABT' && code !== 'rate-limited') lost.push(r.stop!);
            elapsed = this.clock() - started;
            if (attempt >= 2 || !(r.method === 'getVehicleLocations' && r.mode === 'BUS')
              || !(empty || RETRY_CODES.includes(code)) || elapsed >= ARCHIVE_START_MS
              || this.clock() < (s.pauseUntil ?? 0) || !spare) return;
            spare = false;
          }
        }
      });
      // A call that was never sent gives its reservation back; one that started counts, answered or not (Neon Nov30 a).
      const hour = String(Math.floor(plan.at / HOUR));
      if (spare) notSent++;
      if (notSent && s.budget.hours[hour] !== undefined) s.budget.hours[hour] = Math.max(0, s.budget.hours[hour]! - notSent);
      // A light rail mode is marked same-as-bus (for the status only) when its answer holds exactly the same vehicle
      // records, field for field, as the same poll's BUS answer.
      // Rough coverage numbers are not enough: different answers can share them (Codex, #341).
      // This comparison is diagnostic only. An unusual record that cannot be stringified still archives as received.
      try {
        for (const entry of entries) {
          if (entry.method === 'getVehicleLocations' && entry.mode !== 'BUS' && entry.status === 'ok' && s.railSame) {
            delete s.railSame[entry.mode!];
          }
        }
        const busEntry = entries.find(e => e.method === 'getVehicleLocations' && e.mode === 'BUS' && e.status === 'ok');
        const busRows = busEntry && parsedVehicleRecords(parsedEntries.get(busEntry));
        const busSet = busRows?.length ? new Set(busRows) : undefined;
        for (const e of entries) if (e.method === 'getVehicleLocations' && e.mode !== 'BUS' && e.status === 'ok') {
          const rows = parsedVehicleRecords(parsedEntries.get(e));
          // The whole list must match, not just fit inside BUS: a rail mode that recovers and returns its own
          // smaller list goes back to every poll (Greptile, #341).
          const same = !!busSet && !!rows?.length && new Set(rows).size === busSet.size && rows.every(row => busSet.has(row));
          if (same) (s.railSame ??= {})[e.mode!] = e.receivedAt;
        }
      } catch { /* Leave coverage without an exact comparison. */ }
      // The longest waiting first.
      const again = [...unsentAgain, ...s.boardsAgain ?? [], ...lost].slice(0, BOARDS_AGAIN_MAX);
      if (again.length) s.boardsAgain = again;
      if (unstarted !== undefined) {
        // Same combined bus + light rail list as prepare(), so a skipped rail board goes first next poll (Codex, Greptile on #329).
        const at = boardLocations(s).indexOf(unstarted);
        if (at >= 0) s.cursor = at;
      }
      if (roster) {
        const updated = boardLocations(s);
        // Start from the first board if the roster changed, without delaying the gap deadline.
        if (roster.length !== updated.length || roster.some((stop, i) => stop !== updated[i])) s.cursor = 0;
      }
      if (entries.length) {
        const order = (e: Entry) => e.mode ?? e.stop ?? (e.trip ? tripKey(e.trip) : '');
        entries.sort((a, b) => a.method.localeCompare(b.method) || order(a).localeCompare(order(b)));
        const bytes = encode(JSON.stringify({ v: 1, source: 'NJ Transit BUSDV2', responses: entries }));
        if (containsEcho(bytes)) fail(undefined, 'invalid-response');
        else {
          const response: LocalResponse = { feed: 'busdv-poll', receivedAt: Math.max(...entries.map(e => e.receivedAt)), bytes };
          if (this.indexBoards) {
            try {
              response.boardSightings = parsedBoardSightings(entries, entry => parsedEntries.get(entry),
                () => { response.boardIndexDropped = true; }, (stop, at) => this.boardSamples.set(stop, at));
            } catch { response.boardIndexDropped = true; }
          }
          responses.push(response);
        }
      }
      s.reason = failures[0]?.code ?? 'ready';
      return finish();
    } finally { this.collecting = false; }
  }
}
