import { corridorLine } from './corridor';
import { distanceM } from './direction';
import { departureKey, MAX_DEPARTURE_QUERIES, type DepartureEvidence, type DepartureRequest } from './liveDepartures';
import { isNyTerminal } from './place';
import { departuresOn, isServiceActive, tripArrivalAt } from './schedule';
import { addDays, localYmd, parseYmd, zonedWallTime } from './time';
import type { Dataset, Departure } from './types';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
export const THREE_MILES_M = 4828;
export const ROAD_BATCH_SIZE = 40;
/** The most stops one search asks the server about. Drives worked out on the phone have no such limit. */
export const ROAD_STOP_LIMIT = 2 * ROAD_BATCH_SIZE;
/** How many of a bus's best stops get a live check at once: the best one, and the next best in case the bus skips or has passed it. */
export const LIVE_STOPS = 5;
/** FOSSGIS was seen taking up to about 8 s per call (Dec 4), and a batch makes two calls 1.1 s apart. */
export const ROAD_WORKER_DEADLINE = 25_000;
/** The phone waits 5 s longer than the Worker (room for a CORS preflight on a slow phone network), so it gets the Worker's answer or its 504. */
export const ROAD_PHONE_TIMEOUT = ROAD_WORKER_DEADLINE + 5_000;
export const PARK_AND_WALK = 2 * MINUTE;
/** Stops up to 1.5 road miles away also get a walking time. */
export const WALK_METERS = 2414;

export type Coordinates = { lat: number; lon: number };
export type RoadStop = Coordinates & { id: string };
export type RoadTime = { id: string; driveMin: number; driveMeters: number; driveMiles: number; walkMin: number | null };
export type RoadAnswer = { askedAt: number; source: 'FOSSGIS OSRM'; stops: RoadTime[] };
export type NyNowStop = RoadStop & { lines: string[]; distanceM: number };

export function nyNowCandidates(ds: Dataset, origin: Coordinates) {
  const stops = new Map(ds.stops.map(s => [s.id, s]));
  const lines = new Map(ds.routes.map(r => [r.id, corridorLine(r.shortName)]));
  const services = new Map(Object.entries(ds.calendars).map(([id, cal]) => {
    let active = cal.added.some(date => isServiceActive(cal, date));
    for (let date = cal.start; !active && cal.days.some(Boolean) && date <= cal.end; date = addDays(date, 1)) {
      active = isServiceActive(cal, date);
    }
    return [id, active];
  }));
  const trips = new Map<string, Dataset['trips']>();
  for (const trip of ds.trips) {
    if (!services.get(trip.serviceId) || !Number.isFinite(trip.times.at(-1))) continue;
    const group = trips.get(trip.patternId) ?? [];
    group.push(trip);
    trips.set(trip.patternId, group);
  }
  const nearby = new Map<string, NyNowStop>();
  for (const pattern of ds.patterns) {
    const line = lines.get(pattern.routeId), departures = trips.get(pattern.id);
    if (!line || !departures?.length) continue;
    const terminal = pattern.stopIds.findIndex((id, i) => isNyTerminal(stops.get(id)?.terminal) && !pattern.noDropOff?.includes(i));
    for (let i = 0; i < terminal; i++) {
      if (pattern.noPickup?.includes(i) || !departures.some(trip => Number.isFinite(trip.times[i]))) continue;
      const stop = stops.get(pattern.stopIds[i]!);
      if (stop?.lat === undefined || stop.lon === undefined || isNyTerminal(stop.terminal)) continue;
      const existing = nearby.get(stop.id);
      if (existing) {
        if (!existing.lines.includes(line)) existing.lines.push(line);
        continue;
      }
      const point = { lat: stop.lat, lon: stop.lon };
      const meters = distanceM(origin, point);
      if (meters <= THREE_MILES_M) nearby.set(stop.id, { ...point, id: stop.id, lines: [line], distanceM: meters });
    }
  }
  const ordered = [...nearby.values()].sort((a, b) => a.distanceM - b.distanceM || a.id.localeCompare(b.id));
  return { stops: ordered, lines: linesOf(ordered) };
}

const linesOf = (stops: readonly NyNowStop[]) => [...new Set(stops.flatMap(stop => stop.lines))].sort((a, b) => Number(a) - Number(b));

/** The stops to ask the server about when the phone has no road map: the closest ones, with every line kept. */
export function nyNowServerStops(ordered: readonly NyNowStop[]): readonly NyNowStop[] {
  if (ordered.length <= ROAD_STOP_LIMIT) return ordered;
  const closestByLine = linesOf(ordered).map(line => ordered.filter(stop => stop.lines.includes(line)).slice(0, 3));
  const chosen = new Set<NyNowStop>();
  // Give each line its nearest stop before reserving a second or third within the road lookup limit.
  for (let rank = 0; rank < 3 && chosen.size < ROAD_STOP_LIMIT; rank++) {
    for (const stops of closestByLine) {
      if (chosen.size >= ROAD_STOP_LIMIT) break;
      const stop = stops[rank];
      if (stop) chosen.add(stop);
    }
  }
  for (const stop of ordered) {
    if (chosen.size >= ROAD_STOP_LIMIT) break;
    chosen.add(stop);
  }
  return ordered.filter(stop => chosen.has(stop));
}

export type NyNowMode = 'now' | 'leave' | 'arrive';
export type NyNowWindow = { mode: NyNowMode; start: number; end: number; lookback: number };

export function nyNowWallTime(hhmm: string, now: number, tz: string): number | undefined {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(hhmm)) return;
  const [hour, minute] = hhmm.split(':').map(Number) as [number, number];
  const date = localYmd(now, tz);
  const wallTime = (ymd: string) => zonedWallTime(...parseYmd(ymd), hour, minute, tz);
  const today = wallTime(date);
  return today < now ? wallTime(addDays(date, 1)) : today;
}

export function nyNowWindow(mode: NyNowMode, now: number, at?: number): NyNowWindow | undefined {
  if (mode !== 'now' && at === undefined) return;
  const start = mode === 'leave' ? at! : now;
  return { mode, start, end: mode === 'arrive' ? at! : start + 4 * HOUR, lookback: start - now < 2 * HOUR ? start - 2 * HOUR : start };
}

export type NyNowDeparture = { dep: Departure; stopId: string; terminalStopId: string; scheduledArrival?: number; query: DepartureRequest };
export const nyNowDepartureKey = (d: NyNowDeparture) => departureKey(d.query);

export function nyNowDepartures(ds: Dataset, stopIds: Iterable<string>, window: NyNowWindow, lines: ReadonlySet<string>): NyNowDeparture[] {
  const tz = ds.meta.timezone, dates = [];
  const endDate = localYmd(window.end, tz);
  for (let date = localYmd(window.lookback, tz); date <= endDate; date = addDays(date, 1)) dates.push(date);
  const terminals = new Set(ds.stops.filter(s => isNyTerminal(s.terminal)).map(s => s.id));
  const trips = new Map(ds.trips.map(t => [t.id, t]));
  const candidates = new Map<string, NyNowDeparture>(), selectedStops = new Set(stopIds);
  if (!selectedStops.size || !lines.size) return [];
  for (const date of dates) for (const dep of departuresOn(ds, { stopIds: selectedStops, date })) {
    const stopId = dep.pattern.stopIds[dep.stopIndex]!;
    const line = corridorLine(dep.route.shortName);
    if (!line || !lines.has(line) || terminals.has(stopId) || dep.departs < window.lookback || dep.departs > window.end) continue;
    const toStopIndex = dep.pattern.stopIds.findIndex((id, i) => i > dep.stopIndex && terminals.has(id) && !dep.pattern.noDropOff?.includes(i));
    if (toStopIndex < 0) continue;
    const trip = trips.get(dep.tripId)!;
    // A departure time is not an arrival; without a published arrival the card says it is unknown.
    const scheduledArrival = tripArrivalAt(ds, trip, dep.serviceDate, toStopIndex);
    const query = { tripId: dep.tripId, serviceDate: dep.serviceDate, stopIndex: dep.stopIndex, toStopIndex };
    candidates.set(JSON.stringify([dep.tripInstanceId, dep.stopIndex]), { dep, stopId, terminalStopId: dep.pattern.stopIds[toStopIndex]!, scheduledArrival, query });
  }
  return [...candidates.values()];
}

export function nyNowLiveBatches(candidates: readonly NyNowDeparture[]): NyNowDeparture[][] {
  const byTrip = new Map<string, Map<string, NyNowDeparture>>();
  for (const candidate of candidates) {
    const id = candidate.dep.tripInstanceId;
    const stops = byTrip.get(id) ?? new Map();
    stops.set(nyNowDepartureKey(candidate), candidate);
    byTrip.set(id, stops);
  }
  const batches: NyNowDeparture[][] = [];
  let pending: NyNowDeparture[] = [];
  for (const group of byTrip.values()) {
    const stops = [...group.values()];
    if (pending.length + stops.length > MAX_DEPARTURE_QUERIES && pending.length) {
      batches.push(pending);
      pending = [];
    }
    while (stops.length > MAX_DEPARTURE_QUERIES) batches.push(stops.splice(0, MAX_DEPARTURE_QUERIES));
    pending.push(...stops);
  }
  if (pending.length) batches.push(pending);
  return batches;
}

export function withinRoadMiles(stops: readonly RoadTime[]) {
  return new Map(stops.filter(s => s.driveMeters <= THREE_MILES_M).map(s => [s.id, s]));
}

/** Each bus's best stops, the ones that let the rider leave latest (a late bus is late at all of them, so the order holds),
    and its last one here, which tells whether the bus is still coming. */
export function nyNowFirstStops(candidates: readonly NyNowDeparture[], roads: ReadonlyMap<string, RoadTime>): NyNowDeparture[] {
  const byTrip = new Map<string, { candidate: NyNowDeparture; leaveBy: number }[]>();
  for (const candidate of candidates) {
    const road = roads.get(candidate.stopId);
    if (!road) continue;
    const id = candidate.dep.tripInstanceId, stops = byTrip.get(id) ?? [];
    stops.push({ candidate, leaveBy: candidate.dep.departs - road.driveMin * MINUTE });
    byTrip.set(id, stops);
  }
  return [...byTrip.values()].flatMap(stops => {
    const last = lastStop(stops.map(stop => stop.candidate));
    const best = stops.sort((a, b) => b.leaveBy - a.leaveBy || a.candidate.stopId.localeCompare(b.candidate.stopId) || a.candidate.dep.stopIndex - b.candidate.dep.stopIndex)
      .slice(0, LIVE_STOPS).map(stop => stop.candidate);
    return best.includes(last) ? best : [...best, last];
  });
}

const lastStop = (rows: readonly NyNowDeparture[]) => rows.reduce((last, row) => row.dep.stopIndex > last.dep.stopIndex ? row : last);

/** For a bus that none of its best stops lets the rider catch, but that may still come to another one: its stops not asked about yet. */
export function nyNowRestStops(all: readonly NyNowDeparture[], first: readonly NyNowDeparture[], window: NyNowWindow, roads: ReadonlyMap<string, RoadTime> | undefined,
  evidence: Evidence, failedTrips: ReadonlySet<string>): NyNowDeparture[] {
  const asked = new Set(first), byTrip = new Map<string, NyNowDeparture[]>();
  for (const row of first) {
    const id = row.dep.tripInstanceId, rows = byTrip.get(id);
    if (rows) rows.push(row); else byTrip.set(id, [row]);
  }
  const last = new Map([...byTrip].map(([id, rows]) => [id, lastStop(rows)]));
  const best = first.filter(row => last.get(row.dep.tripInstanceId) !== row);
  const caught = new Set(nyNowOptions(best, window, roads, evidence, failedTrips).map(option => option.dep.tripInstanceId));
  const coming = new Set([...last].filter(([id, row]) => {
    const report = evidence(row);
    if (caught.has(id) || failedTrips.has(id) || excludedTrip(report) || report?.kind === 'passed') return false;
    if (window.mode === 'arrive' && (report?.arrival?.at ?? row.scheduledArrival ?? Infinity) > window.end) return false;
    if (report?.boarding) return report.boarding.at >= window.start;
    // No estimate at the last stop: a bus reported at another stop may be running late, so its scheduled time proves nothing.
    return row.dep.departs >= window.start || byTrip.get(id)!.some(other => ['passed', 'live'].includes(evidence(other)?.kind ?? ''));
  }).map(([id]) => id));
  return all.filter(row => coming.has(row.dep.tripInstanceId) && !asked.has(row));
}

export type NyNowOption = NyNowDeparture & {
  boarding: number; arrival?: number; leaveBy?: number; total?: number;
  road?: RoadTime; evidence?: DepartureEvidence; liveBoarding: boolean; liveArrival: boolean;
  /** The arrival is the timetable's plus how late NJ Transit has the bus at the stop: Dale's estimate, never shown as the timetable's. */
  arrivalEstimated?: boolean;
  predictionAt?: number;
};
type Evidence = (candidate: NyNowDeparture) => DepartureEvidence | undefined;
const excludedTrip = (e: DepartureEvidence | undefined) => e?.kind === 'cancelled' || e?.kind === 'destination-skipped';
const tripOrder = (a: NyNowOption, b: NyNowOption) => a.dep.tripInstanceId.localeCompare(b.dep.tripInstanceId);
const leaveTime = (option: NyNowOption) => option.leaveBy ?? option.boarding;

export function nyNowOptions(candidates: readonly NyNowDeparture[], window: NyNowWindow, roads?: ReadonlyMap<string, RoadTime>,
  evidence: Evidence = () => undefined, failedTrips: ReadonlySet<string> = new Set()): NyNowOption[] {
  const reported = candidates.map(candidate => ({ candidate, report: evidence(candidate) }));
  const excluded = new Set(reported.filter(row => excludedTrip(row.report)).map(row => row.candidate.dep.tripInstanceId));
  const byTrip = new Map<string, NyNowOption>();
  for (const { candidate, report } of reported) {
    const id = candidate.dep.tripInstanceId;
    if (excluded.has(id)) continue;
    // A confirmed pass or skip at this stop still holds when a sibling batch of the bus failed.
    if (report?.kind === 'passed' || report?.kind === 'boarding-skipped') continue;
    const e = failedTrips.has(id) ? { kind: 'unavailable' as const } : report;
    const road = roads?.get(candidate.stopId);
    if (roads && !road) continue;
    const liveBoarding = e?.kind === 'live' ? e.boarding : undefined;
    const liveArrival = e?.kind === 'live' || e?.kind === 'no-prediction' ? e.arrival : undefined;
    if (candidate.dep.departs < window.start && !liveBoarding) continue;
    const boarding = liveBoarding?.at ?? candidate.dep.departs;
    const leaveBy = road ? boarding - road.driveMin * MINUTE - PARK_AND_WALK : undefined;
    if ((leaveBy ?? boarding) < window.start || boarding > window.end) continue;

    // NJ Transit timed the bus at the stop but not at the terminal: it gets there about that much later than the timetable says, not at
    // its timetable time, which made a late bus look fastest and kept it under an arrive-by it would miss (Jan 1, 2027). Lateness
    // carries: on December 2026 weekdays the 165 ran a middle 8 minutes late at its last New Jersey stop and 10 at Port Authority.
    const lateBy = liveBoarding && !liveArrival ? Math.max(0, liveBoarding.at - candidate.dep.departs) : 0;
    let arrival = liveArrival?.at ?? (candidate.scheduledArrival === undefined ? undefined : candidate.scheduledArrival + lateBy);
    if (arrival !== undefined && arrival <= boarding) {
      if (liveArrival && !liveBoarding) continue;
      arrival = undefined;
    }
    if (window.mode === 'arrive' && (arrival === undefined || arrival > window.end)) continue;
    // The card's source age is the older of the two predictions it uses.
    const observed = [liveBoarding?.observedAt, liveArrival?.observedAt].filter((at): at is number => at !== undefined);
    const predictionAt = observed.length ? Math.min(...observed) : undefined;
    const option: NyNowOption = { ...candidate, boarding, arrival, leaveBy, road, evidence: e,
      liveBoarding: Boolean(liveBoarding), liveArrival: Boolean(liveArrival && arrival !== undefined),
      ...(lateBy > 0 && arrival !== undefined && { arrivalEstimated: true }),
      predictionAt: arrival === undefined ? liveBoarding?.observedAt : predictionAt,
      total: arrival !== undefined && leaveBy !== undefined ? arrival - leaveBy : undefined };
    const previous = byTrip.get(id);
    if (!previous || leaveTime(option) > leaveTime(previous) || (leaveTime(option) === leaveTime(previous)
      && (option.stopId.localeCompare(previous.stopId) || option.dep.stopIndex - previous.dep.stopIndex) < 0)) byTrip.set(id, option);
  }
  return [...byTrip.values()].sort((a, b) => {
    if (a.arrival === undefined || b.arrival === undefined) {
      if (a.arrival === b.arrival) return a.boarding - b.boarding || tripOrder(a, b);
      return a.arrival === undefined ? 1 : -1;
    }
    if (window.mode === 'leave') return leaveTime(a) - leaveTime(b) || a.arrival - b.arrival || tripOrder(a, b);
    if (window.mode === 'arrive') return b.arrival - a.arrival || leaveTime(b) - leaveTime(a) || tripOrder(a, b);
    return a.arrival - b.arrival || leaveTime(b) - leaveTime(a) || tripOrder(a, b);
  });
}

export function fastestNyNow(options: readonly NyNowOption[]): string | undefined {
  let best: NyNowOption | undefined;
  for (const option of options) {
    if (option.total === undefined) continue;
    if (!best || (option.total - best.total! || option.arrival! - best.arrival! || tripOrder(option, best)) < 0) best = option;
  }
  return best?.dep.tripInstanceId;
}
