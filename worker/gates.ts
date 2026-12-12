import { GATE_MAX_AGE_MS, parseLaneGate } from '../src/domain/gate';
import { isServiceActive, tripTimeAt } from '../src/domain/schedule';
import { addDays, localYmd, tzOffsetMinutes } from '../src/domain/time';
import { tripInstanceId, type Dataset } from '../src/domain/types';
import { NjtError } from './njt-client';

export const PABT_TIMING_POINTS: readonly string[] = ['NWYKPABT'];
/** The board is requested for stop PABT, and NJ Transit leaves the timing point as "EMPTY" on those rows (live, Dec 3, 2026).
 * A row with no named timing point is therefore from the stop asked for; any other named point is still dropped. */
const UNNAMED_TIMING_POINTS: readonly unknown[] = ['EMPTY', '', null, undefined];
export { GATE_MAX_AGE_MS };
const TZ = 'America/New_York';
export interface DvRow { public_route: unknown; sched_dep_time: unknown; timing_point_id: unknown; lanegate: unknown; variant?: string }
export interface Posting { tripInstanceId: string; boardingIndex: number; gate: string; door?: string; source: 'njt-departurevision'; receivedAt: number }
export interface GateCandidate { tripInstanceId: string; boardingIndex: number; route: string; at: number }
export type DropReason = 'invalid-date' | 'invalid-gate' | 'unmatched' | 'ambiguous' | 'conflict' | 'wrong-terminal';
export interface GateDiagnostics { day: string; rowsSeen: number; matched: number; drops: Record<DropReason, number>; timingPoints: string[]; scheduleShapes: string[]; gateShapes: string[] }
export function newGateDiagnostics(now: number): GateDiagnostics {
  return { day: localYmd(now, TZ), rowsSeen: 0, matched: 0, drops: { 'invalid-date': 0, 'invalid-gate': 0, unmatched: 0, ambiguous: 0, conflict: 0, 'wrong-terminal': 0 }, timingPoints: [], scheduleShapes: [], gateShapes: [] };
}
/** The most rows read from one whole-terminal board; a rush-hour Port Authority board had 891 (live, Dec 3, 2026). */
export const BOARD_ROWS_MAX = 3000;
const DV_FIELDS = ['public_route', 'sched_dep_time', 'timing_point_id', 'lanegate'] as const;
const field = (v: unknown) => typeof v === 'string' ? v : undefined;
/** The board posts every variant of a route under its base number ("165" for 165, 165P, 165T, 165R and 165RF) and
 * names the variant only as the first word of the sign text ("165T TURNPIKE EXPRESS ORADELL", live, Dec 3, 2026).
 * Keep only that first word, and only when it is a route number that starts with the posted route; the rest of the
 * sign text is never kept. No variant means the posted route is used, as before. */
export function rowVariant(publicRoute: unknown, header: unknown): string | undefined {
  if (typeof publicRoute !== 'string' || typeof header !== 'string') return undefined;
  const route = publicRoute.trim(), first = header.trim().split(/\s+/, 1)[0] ?? '';
  return route && /^\d{1,4}[A-Z]{0,3}$/.test(first) && first.startsWith(route) ? first : undefined;
}
/** The GTFS route a board row belongs to: its variant when the sign names one, else the posted route. */
export const rowRoute = (row: DvRow): unknown => row.variant ?? row.public_route;
/** Rows from the whole Port Authority board the history recorder already saves (getBusDV, stop PABT, every route),
 * so gates cost no NJ Transit request of their own. Like parseDvResponse it keeps only the four fields; a board in an
 * odd shape gives undefined, never a guess. */
export function boardDvRows(bytes: Uint8Array): DvRow[] | undefined {
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\ufeff/, '')); } catch { return undefined; }
  return parsedBoardDvRows(value);
}
export function parsedBoardDvRows(value: unknown): DvRow[] | undefined {
  const rows: DvRow[] = [];
  let found = false;
  for (const board of Array.isArray(value) ? value : [value]) {
    if (!board || typeof board !== 'object' || Array.isArray(board)) continue;
    for (const [key, list] of Object.entries(board)) {
      if (!/^dvtrip$/i.test(key) || !Array.isArray(list)) continue;
      found = true;
      for (const row of list) {
        // A board over the limit is refused whole, never matched as a partial board (CodeRabbit review on #385).
        if (rows.length >= BOARD_ROWS_MAX) return undefined;
        if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
        const r = row as Record<string, unknown>;
        // A field of the wrong type skips the row, so a bad timing point never turns into a missing one (CodeRabbit review on #385).
        if (DV_FIELDS.some(k => r[k] !== undefined && r[k] !== null && typeof r[k] !== 'string')) continue;
        const variant = rowVariant(r.public_route, r.header);
        rows.push({ public_route: field(r.public_route), sched_dep_time: field(r.sched_dep_time), timing_point_id: field(r.timing_point_id), lanegate: field(r.lanegate), ...(variant && { variant }) });
      }
    }
  }
  return found ? rows : undefined;
}
/** Only copy the four relevant fields (plus the route variant from the sign text). Never retain the body or unrelated row properties. */
export function parseDvResponse(bytes: Uint8Array): DvRow[] {
  if (bytes.byteLength > 256 * 1024) throw new NjtError('response-too-large');
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { throw new NjtError('invalid-response'); }
  const arrays = Array.isArray(value) ? [value] : value && typeof value === 'object'
    ? Object.entries(value).filter(([key]) => /^dvtrip$/i.test(key)).map(([, rows]) => rows) : [];
  if (arrays.length !== 1 || !Array.isArray(arrays[0]) || arrays[0].length > 500) throw new NjtError('invalid-response');
  return arrays[0].map((row: unknown) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new NjtError('invalid-response');
    const r = row as Record<string, unknown>;
    if (['public_route', 'sched_dep_time', 'timing_point_id', 'lanegate'].some(k => r[k] !== undefined && r[k] !== null && typeof r[k] !== 'string')) throw new NjtError('invalid-response');
    const variant = rowVariant(r.public_route, r.header);
    return { public_route: r.public_route, sched_dep_time: r.sched_dep_time, timing_point_id: r.timing_point_id, lanegate: r.lanegate, ...(variant && { variant }) };
  });
}
/** Strict Eastern wall time, rejecting both DST gaps and repeated hours. */
export function parseSchedDepTime(text: unknown): number | null {
  if (typeof text !== 'string' || text.length > 25) return null;
  let y: number, m: number, d: number, h: number, min: number, sec: number;
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):([0-5]\d)(?::([0-5]\d))? (AM|PM)$/.exec(text);
  const military = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):([0-5]\d)(?::([0-5]\d))?$/.exec(text);
  const iso = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):([0-5]\d)(?::([0-5]\d))?$/.exec(text);
  const a = us ?? military ?? iso;
  if (!a) return null;
  if (iso) { y = +a[1]!; m = +a[2]!; d = +a[3]!; } else { m = +a[1]!; d = +a[2]!; y = +a[3]!; }
  h = +a[4]!; min = +a[5]!; sec = +(a[6] ?? 0);
  if (us) { if (h < 1 || h > 12) return null; h = h % 12 + (a[7] === 'PM' ? 12 : 0); }
  if (y < 1900 || y > 9999 || m < 1 || m > 12 || d < 1 || d > 31 || h > 23) return null;
  const wall = Date.UTC(y, m - 1, d, h, min, sec), date = new Date(wall);
  if (date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  const offsets = new Set([tzOffsetMinutes(wall - 86400_000, TZ), tzOffsetMinutes(wall + 86400_000, TZ)]);
  const valid = [...offsets].map(offset => wall - offset * 60_000).filter(at => at + tzOffsetMinutes(at, TZ) * 60_000 === wall);
  return valid.length === 1 ? valid[0]! : null;
}
/** Candidates within this much of now; boards ask for the next 60 minutes, so this leaves room on both sides. */
const CANDIDATE_WINDOW_MS = 3 * 3600_000;
/** All exact PABT calls, including a second terminal boarding call on the same pattern. */
export function gateCandidates(ds: Dataset, now: number): GateCandidate[] {
  // Every service date that can reach the next hours (yesterday's 24:15, tomorrow's 00:15 and the clock-change
  // nights alike), kept or dropped by the real instant tripTimeAt gives, never by service-day seconds (Codex, Greptile #296).
  const today = localYmd(now, TZ), dates = [addDays(today, -1), today, addDays(today, 1)];
  const pabt = new Set(ds.stops.filter(s => s.terminal === 'PABT').map(s => s.id));
  const patterns = new Map(ds.patterns.map(p => [p.id, p])), routes = new Map(ds.routes.map(r => [r.id, r.shortName]));
  const out: GateCandidate[] = [];
  for (const serviceDate of dates) for (const trip of ds.trips) {
    if (!isServiceActive(ds.calendars[trip.serviceId], serviceDate)) continue;
    const p = patterns.get(trip.patternId), route = p && routes.get(p.routeId);
    // Direction IDs are route-specific. Outbound here means leaving PABT for a non-terminal stop.
    if (!p || !route?.trim() || !pabt.has(p.stopIds[0]!) || pabt.has(p.stopIds.at(-1)!)) continue;
    p.stopIds.forEach((id, i) => {
      const seconds = trip.times[i];
      if (!pabt.has(id) || !p.stopIds.slice(i + 1).some(stop => !pabt.has(stop)) || i === p.stopIds.length - 1 || p.noPickup?.includes(i) || trip.estimated?.includes(i) || seconds === undefined || !Number.isFinite(seconds)) return;
      const at = tripTimeAt(ds, trip, serviceDate, i);
      if (at < now - CANDIDATE_WINDOW_MS || at >= now + CANDIDATE_WINDOW_MS) return;
      out.push({ tripInstanceId: tripInstanceId(trip.id, serviceDate), boardingIndex: i, route, at });
    });
  }
  return out;
}
const addShape = (set: string[], value: unknown, shape: boolean) => {
  // Bounded identifier vocabulary only; never arbitrary upstream message/body text.
  if (typeof value !== 'string' || value.length > 64 || !/^[\w\s/:.\-]*$/.test(value)) return;
  const safe = shape ? value.replace(/\d/g, '9') : value;
  if (set.length < 10 && !set.includes(safe)) set.push(safe);
};
export function matchGateRows(rows: DvRow[], candidates: GateCandidate[], receivedAt: number, diagnostics = newGateDiagnostics(receivedAt)): Posting[] {
  const groups = new Map<string, { postings: Posting[]; count: number }>();
  for (const row of rows) {
    diagnostics.rowsSeen++;
    addShape(diagnostics.timingPoints, row.timing_point_id, false); addShape(diagnostics.scheduleShapes, row.sched_dep_time, true); addShape(diagnostics.gateShapes, row.lanegate, true);
    const drop = (reason: DropReason) => { diagnostics.drops[reason]++; };
    if (!PABT_TIMING_POINTS.includes(row.timing_point_id as string) && !UNNAMED_TIMING_POINTS.includes(row.timing_point_id)) { drop('wrong-terminal'); continue; }
    const at = parseSchedDepTime(row.sched_dep_time);
    if (at === null) { drop('invalid-date'); continue; }
    const route = rowRoute(row), found = candidates.filter(c => c.route === route && c.at === at);
    if (found.length !== 1) { drop(found.length ? 'ambiguous' : 'unmatched'); continue; }
    const gate = parseLaneGate(typeof row.lanegate === 'string' ? row.lanegate : null);
    if (!gate) { drop('invalid-gate'); continue; }
    const c = found[0]!, key = JSON.stringify([c.tripInstanceId, c.boardingIndex]);
    const group = groups.get(key) ?? { postings: [], count: 0 };
    group.postings.push({ tripInstanceId: c.tripInstanceId, boardingIndex: c.boardingIndex, ...gate, source: 'njt-departurevision', receivedAt }); group.count++; groups.set(key, group);
  }
  const postings: Posting[] = [];
  for (const group of groups.values()) {
    const first = group.postings[0]!;
    if (group.postings.some(p => p.gate !== first.gate || p.door !== first.door)) diagnostics.drops.conflict += group.count;
    else { postings.push(first); diagnostics.matched += group.count; }
  }
  return postings;
}
