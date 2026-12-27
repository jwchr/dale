import { railLineByCode } from './railLines.ts';
import { addDays, localYmd, serviceTimeToInstant, validServiceDate, weekdayIndex } from './time.ts';

export const RAIL_SCHEDULE_VERSION = 1;
export const RAIL_TIME_ZONE = 'America/New_York';
export const SECAUCUS_NAME = 'Secaucus Junction';
export const NO_RAIL_PICKUP = 1;
export const NO_RAIL_DROP_OFF = 2;
export const MAX_RAIL_MINUTE = 48 * 60 - 1;

const MINUTE_MS = 60_000;
export const MIN_CHANGE_MS = 2 * MINUTE_MS;
export const MIN_CHANGE_SECAUCUS_MS = 5 * MINUTE_MS;
const MAX_CHANGE_MS = 60 * MINUTE_MS;

/** Station index, GTFS arrival and departure minutes, and pickup/drop-off bits. */
export type RailCall = readonly [station: number, arrival: number, departure: number, flags: number];

interface RailStation {
  readonly name: string;
  readonly lat: number;
  readonly lon: number;
  readonly stopIds: readonly string[];
}
interface RailService {
  readonly id: string;
  readonly dates: readonly string[];
}
interface RailRun {
  readonly line: string;
  readonly trainNumber: string;
  readonly headsign: string;
  readonly service: number;
  readonly calls: readonly RailCall[];
}

export interface RailSchedule {
  readonly version: typeof RAIL_SCHEDULE_VERSION;
  readonly source: { readonly name: string; readonly url: string };
  readonly feedStart: string;
  readonly feedEnd: string;
  readonly sha256: string;
  readonly stations: readonly RailStation[];
  readonly services: readonly RailService[];
  readonly trips: readonly RailRun[];
}

function need(condition: unknown, field: string): asserts condition {
  if (!condition) throw new Error(`Invalid rail timetable: ${field}`);
}
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const coordinate = (value: unknown, max: number) => typeof value === 'number' && Math.abs(value) <= max;
const integerIn = (value: unknown, max: number) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;

export function parseRailSchedule(value: unknown): RailSchedule {
  need(record(value) && value.version === RAIL_SCHEDULE_VERSION, 'format version');
  const { source, feedStart, feedEnd, sha256, stations, services, trips } = value;
  need(record(source) && nonempty(source.name) && nonempty(source.url) && URL.canParse(source.url)
    && new URL(source.url).protocol === 'https:', 'source name or address');
  need(validServiceDate(feedStart) && validServiceDate(feedEnd) && feedStart >= '10000101' && feedStart <= feedEnd, 'feed dates');
  need(typeof sha256 === 'string' && /^[a-f0-9]{64}$/.test(sha256), 'SHA-256');
  need(Array.isArray(stations) && stations.length >= 3, 'stations');
  const names = new Set<string>(), stopIds = new Set<string>();
  for (const station of stations) {
    need(record(station) && nonempty(station.name) && !names.has(station.name), 'unique station name');
    names.add(station.name);
    need(coordinate(station.lat, 90) && coordinate(station.lon, 180), 'station coordinates');
    need(Array.isArray(station.stopIds) && station.stopIds.length > 0, 'station stop IDs');
    need(station.name !== SECAUCUS_NAME || station.stopIds.length >= 2, 'Secaucus stop IDs');
    for (const id of station.stopIds) {
      need(nonempty(id) && !stopIds.has(id), 'unique station stop ID');
      stopIds.add(id);
    }
  }
  need(names.has(SECAUCUS_NAME) && names.has('Hoboken') && names.has('New York Penn Station'), 'Penn, Secaucus or Hoboken is missing');

  need(Array.isArray(services) && services.length > 0, 'services');
  const serviceIds = new Set<string>();
  for (const service of services) {
    need(record(service) && nonempty(service.id) && !serviceIds.has(service.id), 'unique service ID');
    serviceIds.add(service.id);
    need(Array.isArray(service.dates) && service.dates.length > 0, 'service dates');
    let last = '';
    for (const date of service.dates) {
      need(validServiceDate(date) && date > last && date >= feedStart && date <= feedEnd, 'service dates out of order or range');
      last = date;
    }
  }

  need(Array.isArray(trips) && trips.length > 0, 'trips');
  const usedServices = new Set<number>();
  for (const trip of trips) {
    need(record(trip) && nonempty(trip.line) && railLineByCode(trip.line), 'commuter rail line');
    need(nonempty(trip.trainNumber) && nonempty(trip.headsign), 'train number or headsign');
    const service = trip.service;
    need(typeof service === 'number' && integerIn(service, services.length - 1), 'service index');
    usedServices.add(service);
    need(Array.isArray(trip.calls) && trip.calls.length >= 2, 'trip calls');
    let previousDeparture = 0;
    const visited = new Set<number>();
    for (const call of trip.calls) {
      need(Array.isArray(call) && call.length === 4, 'station call');
      const [station, arrival, departure, flags] = call;
      need(integerIn(station, stations.length - 1), 'station index');
      visited.add(station);
      need(integerIn(arrival, MAX_RAIL_MINUTE) && integerIn(departure, MAX_RAIL_MINUTE), 'station call minutes');
      need(arrival >= previousDeparture && departure >= arrival, 'trip times go backward');
      need(integerIn(flags, NO_RAIL_PICKUP | NO_RAIL_DROP_OFF), 'station call flags');
      previousDeparture = departure;
    }
    need(visited.size >= 2, 'trip needs two distinct stations');
  }
  const datesWithTrains = new Set([...usedServices].flatMap(index => (services[index] as RailService).dates));
  for (let date = feedStart; date <= feedEnd; date = addDays(date, 1)) {
    need(weekdayIndex(date) >= 5 || datesWithTrains.has(date), `${date} has no trains on a weekday`);
    if (date === feedEnd) break;
  }
  return value as unknown as RailSchedule;
}

export interface RailLeg {
  line: string;
  trainNumber: string;
  date: string;
  headsign: string;
  from: number;
  to: number;
  departs: number;
  arrives: number;
}

interface RailChange {
  station: number;
  waitMs: number;
  tight: boolean;
}

export type RailTrip = { departs: number; arrives: number } & (
  { legs: [RailLeg]; change?: never } | { legs: [RailLeg, RailLeg]; change: RailChange }
);

export type TrainRuns = (leg: RailLeg) => boolean;

interface RailQuery {
  from: number;
  to: number;
  at: number;
  horizonMs: number;
  limit: number;
  /** Keep every direct candidate in the search so an onward leg can determine the best trip. */
  directOnly?: boolean;
  /** Trains to leave out of the search, such as those NJ Transit cancelled, so the next best trip takes their place. */
  runs?: TrainRuns;
}

type RailResult = { state: 'ok'; trips: RailTrip[] } | { state: 'outside-timetable'; from: number; until: number };

interface Boarding {
  trip: RailRun;
  stop: number;
}
interface LegInstance {
  leg: RailLeg;
  trip: RailRun;
}
interface RailIndex {
  byStation: Map<number, Boarding[]>[];
  dateServices: Map<string, number[]>;
  secaucus: number;
  firstMinute: number;
  lastMinute: number;
}

const indexes = new WeakMap<RailSchedule, RailIndex>();
function indexSchedule(schedule: RailSchedule): RailIndex {
  const cached = indexes.get(schedule);
  if (cached) return cached;
  const byStation = schedule.stations.map(() => new Map<number, Boarding[]>());
  let firstMinute = Infinity, lastMinute = -Infinity;
  for (const trip of schedule.trips) {
    for (const [stop, [station, , departure, flags]] of trip.calls.entries()) {
      if (stop === trip.calls.length - 1 || flags & NO_RAIL_PICKUP) continue;
      const byService = byStation[station]!;
      const boards = byService.get(trip.service) ?? [];
      if (!boards.length) byService.set(trip.service, boards);
      boards.push({ trip, stop });
      firstMinute = Math.min(firstMinute, departure);
      lastMinute = Math.max(lastMinute, departure);
    }
  }
  const dateServices = new Map<string, number[]>();
  for (const [i, service] of schedule.services.entries()) {
    for (const date of service.dates) {
      const active = dateServices.get(date) ?? [];
      if (!active.length) dateServices.set(date, active);
      active.push(i);
    }
  }
  const secaucus = schedule.stations.findIndex(station => station.name === SECAUCUS_NAME);
  const index = { byStation, dateServices, secaucus, firstMinute, lastMinute };
  indexes.set(schedule, index);
  return index;
}

const gtfsStart = (date: string) => serviceTimeToInstant(date, 0, RAIL_TIME_ZONE);

function serviceRange(index: RailIndex, from: number, until: number) {
  let first = localYmd(from, RAIL_TIME_ZONE), last = localYmd(until, RAIL_TIME_ZONE);
  // Overnights can belong to an earlier service. On spring-forward night the next service can begin before midnight.
  for (let prior = addDays(first, -1); gtfsStart(prior) + index.lastMinute * MINUTE_MS >= from; prior = addDays(prior, -1)) first = prior;
  const next = addDays(last, 1);
  if (gtfsStart(next) + index.firstMinute * MINUTE_MS <= until) last = next;
  return { first, last };
}

function findLegs(
  schedule: RailSchedule, index: RailIndex, from: number, to: number, at: number, until: number, runs: TrainRuns = () => true, allArrivals = false,
): LegInstance[] {
  const { first, last } = serviceRange(index, at, until);
  const boardings = index.byStation[from]!;
  const found: LegInstance[] = [];
  for (let date = first < schedule.feedStart ? schedule.feedStart : first; date <= last && date <= schedule.feedEnd; date = addDays(date, 1)) {
    const active = index.dateServices.get(date);
    if (!active) continue;
    const start = gtfsStart(date);
    for (const service of active) {
      for (const { trip, stop } of boardings.get(service) ?? []) {
        const departs = start + trip.calls[stop]![2] * MINUTE_MS;
        if (departs < at || departs > until) continue;
        for (let i = stop + 1; i < trip.calls.length; i++) {
          const [station, arrival, , flags] = trip.calls[i]!;
          if (station !== to || flags & NO_RAIL_DROP_OFF) continue;
          const leg = { line: trip.line, trainNumber: trip.trainNumber, date, headsign: trip.headsign, from, to, departs, arrives: start + arrival * MINUTE_MS };
          if (runs(leg)) found.push({ leg, trip });
          // A later visit can make a connection possible after a long wait.
          if (!allArrivals) break;
        }
      }
    }
  }
  return found;
}

type Connection = Extract<RailTrip, { change: RailChange }>;

function connections(first: LegInstance[], last: LegInstance[], station: number): Connection[] {
  first.sort((a, b) => b.leg.departs - a.leg.departs || a.leg.arrives - b.leg.arrives);
  const byDate = new Map<string, Map<RailRun, Connection>>();
  for (const second of last) {
    const choices = byDate.get(second.leg.date) ?? new Map<RailRun, Connection>();
    byDate.set(second.leg.date, choices);
    for (const initial of first) {
      if (initial.leg.date === second.leg.date && initial.leg.trainNumber === second.leg.trainNumber) continue;
      const waitMs = second.leg.departs - initial.leg.arrives;
      if (!(waitMs >= MIN_CHANGE_MS && waitMs <= MAX_CHANGE_MS)) continue;
      const tight = waitMs < MIN_CHANGE_SECAUCUS_MS;
      const { departs } = initial.leg, { arrives } = second.leg;
      const prior = choices.get(second.trip);
      if (!prior || (prior.change.tight && !tight) || (prior.change.tight === tight
        && (departs > prior.departs || (departs === prior.departs && arrives < prior.arrives)))) {
        choices.set(second.trip, { departs, arrives, legs: [initial.leg, second.leg], change: { station, waitMs, tight } });
      }
      // Only a safe option can improve on the first eligible tight option for this departure.
      if (!tight) break;
    }
  }
  return [...byDate.values()].flatMap(choices => [...choices.values()]);
}

const changeRank = (trip: RailTrip) => trip.change ? (trip.change.tight ? 2 : 1) : 0;

export function railTrips(schedule: RailSchedule, query: RailQuery): RailResult {
  const { from, to, at, horizonMs, limit } = query;
  const until = at + horizonMs;
  if (!integerIn(from, schedule.stations.length - 1) || !integerIn(to, schedule.stations.length - 1)) {
    throw new RangeError('Invalid rail search station index');
  }
  if (!Number.isSafeInteger(at) || !integerIn(horizonMs, Number.MAX_SAFE_INTEGER)
    || !Number.isSafeInteger(until) || !integerIn(limit, Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('Invalid rail search time, horizon or limit');
  }
  const index = indexSchedule(schedule);
  const { first, last } = serviceRange(index, at, until);
  if (first < schedule.feedStart || last > schedule.feedEnd) return { state: 'outside-timetable', from: at, until };

  if (limit === 0) return { state: 'ok', trips: [] };

  const trips: RailTrip[] = findLegs(schedule, index, from, to, at, until, query.runs)
    .map(({ leg }) => ({ departs: leg.departs, arrives: leg.arrives, legs: [leg] }));
  if (query.directOnly) return { state: 'ok', trips: trips.sort((a, b) => a.arrives - b.arrives || b.departs - a.departs).slice(0, limit) };
  const { secaucus } = index;
  if (from !== secaucus && to !== secaucus) {
    const firstLegs = findLegs(schedule, index, from, secaucus, at, until, query.runs, true);
    if (firstLegs.length) {
      let earliest = Infinity, latest = -Infinity;
      for (const { leg } of firstLegs) {
        earliest = Math.min(earliest, leg.arrives);
        latest = Math.max(latest, leg.arrives);
      }
      // The first departure is inside the horizon. The connecting departure may be later.
      const changeFrom = earliest + MIN_CHANGE_MS, changeUntil = latest + MAX_CHANGE_MS;
      if (serviceRange(index, changeFrom, changeUntil).last > schedule.feedEnd) return { state: 'outside-timetable', from: at, until };
      const lastLegs = findLegs(schedule, index, secaucus, to, changeFrom, changeUntil, query.runs);
      for (const connection of connections(firstLegs, lastLegs, secaucus)) trips.push(connection);
    }
  }

  trips.sort((a, b) => a.arrives - b.arrives || b.departs - a.departs || changeRank(a) - changeRank(b));
  let latest = -Infinity, latestSafe = -Infinity;
  const best: RailTrip[] = [];
  for (const trip of trips) {
    const tight = trip.change?.tight;
    if (trip.departs <= (tight ? latest : latestSafe)) continue;
    best.push(trip);
    latest = Math.max(latest, trip.departs);
    if (!tight) latestSafe = trip.departs;
    if (best.length === limit) break;
  }
  return { state: 'ok', trips: best };
}
