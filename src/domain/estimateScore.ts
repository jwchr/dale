import { isoDate, type ArrivalEvent, type Continuity } from './arrivalConfidence';
import { byId } from './datasetIndex';
import { readPredictionRows } from './earlierBuses';
import { addEstimate, emptyLeads, sumEstimateCounts, type EstimateDayCounts } from './estimateDay';
import { compareEstimate, NJT_HORIZONS, scoreNjtEstimates, type EstimateAbstention, type EstimateKind, type EstimateOutcome, type ObservedArrival } from './etaBacktest';
import { GPS_BRACKET_MS } from './gpsArrivals';
import { PLACE_AGE_MS } from './busCheck';
import { integer, object } from './guards';
import { LIVE_MAX_AGE_MS, type LivePrediction } from './liveBus';
import { isServiceActive, tripTimeAt } from './schedule';
import { validServiceDate } from './time';
import type { Dataset } from './types';

export const MULTIPLE_VEHICLES = Symbol('multiple-vehicles');
export const SECOND_BUS_MIN_STOPS = 5;

/** A trip this long past its last scheduled stop is over, whatever its bus still says. */
export const LATE_ROOM_MS = 3 * 3600_000;
const QUIET_MS = 30 * 60_000;

/** From the first scheduled stop of a service date to its last. */
export function serviceSpan(dataset: Dataset, date: string): { from: number; to: number } | undefined {
  const active = new Set(Object.keys(dataset.calendars).filter(id => isServiceActive(dataset.calendars[id], date)));
  // GTFS times for this date share an origin, including on days when clocks change.
  // Find the endpoint trips in schedule seconds before converting their endpoints to UTC.
  let first: Dataset['trips'][number] | undefined, last: Dataset['trips'][number] | undefined;
  for (const trip of dataset.trips) {
    if (!active.has(trip.serviceId) || !trip.times.length) continue;
    if (!first || trip.times[0]! < first.times[0]!) first = trip;
    if (!last || trip.times.at(-1)! > last.times.at(-1)!) last = trip;
  }
  return first && last && { from: tripTimeAt(dataset, first, date, 0), to: tripTimeAt(dataset, last, date, last.times.length - 1) };
}

/** Which trips of a day under way are over at `at`, for `closeTrips`: half an hour past the last scheduled stop with its
 *  bus quiet for as long, or LATE_ROOM_MS past it. A trip an earlier timetable had goes by its bus alone. */
export function tripOver(dataset: Dataset, date: string, at: number) {
  const { trips } = byId(dataset);
  return (id: string, lastPassAt: number | undefined) => {
    const trip = trips.get(id.slice(0, id.lastIndexOf('@')));
    if (!trip?.times.length) return lastPassAt !== undefined && at > lastPassAt + LATE_ROOM_MS;
    const end = tripTimeAt(dataset, trip, date, trip.times.length - 1);
    return at > end + LATE_ROOM_MS || (lastPassAt !== undefined && at > Math.max(end, lastPassAt) + QUIET_MS);
  };
}

type Estimate = Pick<LivePrediction, 'at' | 'kind'>;
interface EstimateSnapshot { kept: Map<number, Estimate>; latest: number }
interface OpenStop { live: EstimateSnapshot; frozen: Map<PassAction, EstimateSnapshot> }
/** `brief` is the error in ms for each lead time, or why there is none. It is all a saved day keeps, and all its counts need. */
interface EstimatePass { route: string; how: ArrivalEvent['how']; brief: (number | EstimateAbstention)[]; outcomes?: EstimateOutcome[] }
interface Candidate { order: number; stopId: string; score?: EstimatePass }
interface EstimateBus { firstAt: number; stopIds: Set<string>; passes: Map<number, Candidate> }
interface EstimateTrip { stops: Map<string, OpenStop>; buses: Map<string, EstimateBus>; cancelledAt?: number; lastPassAt?: number }
interface PassAction { stopKey: string; event: Pick<ArrivalEvent, 'arrivedAt' | 'how'>; route: string; notBefore?: number; notAfter?: number; scheduledAt: number; candidate: Candidate; cutoff?: number }
type EstimateAction = { at: number; id: string } & (
  { update: Record<string, unknown>; stopIds: readonly string[]; omitted: boolean; receivedAt: number }
  | { pass: PassAction; freeze: boolean });
type SavedSnapshot = [latest: number, kept: [number, number, EstimateKind][]];
type SavedPass = [order: number, stopKey: string, route: string, how: ArrivalEvent['how'] | null, arrivedAt: number,
  notBefore: number | null, notAfter: number | null, scheduledAt: number, cutoff: number | null];
/** One open service day as plain JSON. It holds trip IDs and bus tags, so it stays in the Worker's private store.
 *  An arrival not made between two fixes keeps its place, because the first one at a stop counts, but no errors. */
export interface SavedEstimateDay {
  v: 1; date: string; order: number; passes: SavedPass[]; stopLists: (readonly string[])[]; closed: string[]; counts: EstimateDayCounts;
  pending: ([at: number, id: string, pass: number, freeze: 0 | 1]
    | [at: number, id: string, update: Record<string, unknown>, stopList: number, omitted: 0 | 1, receivedAt: number])[];
  trips: [id: string, cancelledAt: number | null, lastPassAt: number | null,
    stops: [key: string, live: SavedSnapshot, frozen?: [pass: number, snapshot: SavedSnapshot][]][],
    buses: [tag: string, firstAt: number, passes: [stopIndex: number, stopId: string, order: number, route?: string, ...brief: EstimatePass['brief']][]][]][];
}
interface EstimateDay { pending: EstimateAction[]; trips: Map<string, EstimateTrip>; closed: Set<string>; done: CompletedDay }
/** `counts` is what trips closed before a save added up to. */
interface CompletedDay { passes: EstimatePass[]; trips: number; ofTrips: number; tripsWithMultipleVehicles: number; counts?: EstimateDayCounts['routes'] }

const estimateStopKey = (index: number, stopId: string) => `${index}|${stopId}`;
const tripShare = (trips: number, ofTrips: number) => ({ trips, ofTrips, share: ofTrips ? trips / ofTrips : null });

function openTrip(day: EstimateDay, id: string) {
  let trip = day.trips.get(id);
  if (!trip) day.trips.set(id, trip = { stops: new Map(), buses: new Map() });
  return trip;
}

function countsOf(day?: CompletedDay): EstimateDayCounts {
  const routes: EstimateDayCounts['routes'] = {};
  for (const { route, how, brief } of day?.passes ?? []) {
    if (how !== 'between-fixes') continue;
    const leads = routes[route] ??= emptyLeads();
    brief.forEach((value, i) => addEstimate(leads[i]!, value));
  }
  for (const [route, leads] of Object.entries(day?.counts ?? {}))
    routes[route] = routes[route] ? leads.map((lead, i) => sumEstimateCounts([lead, routes[route]![i]!])) : leads;
  return { trips: day?.trips ?? 0, ofTrips: day?.ofTrips ?? 0, routes };
}

export class EstimateReplay {
  private readonly days = new Map<string, EstimateDay>();
  private readonly completed = new Map<string, CompletedDay>();
  private passOrder = 0;
  private malformedRows = 0;
  private omittedBatches = 0;

  private openDay(date: string) {
    let day = this.days.get(date);
    if (!day) this.days.set(date, day = { pending: [], trips: new Map(), closed: new Set(), done: { passes: [], trips: 0, ofTrips: 0, tripsWithMultipleVehicles: 0 } });
    return day;
  }

  noteOmission() { this.omittedBatches++; }

  updates(raw: unknown, omitted: boolean, dataset: Dataset, receivedAt: number, oldest: string) {
    if (!Array.isArray(raw)) return;
    const { trips, patterns } = byId(dataset);
    for (const item of raw) {
      const update = object(item), id = update?.tripInstanceId, observedAt = update?.observedAt;
      if (!update || typeof id !== 'string' || id.length > 256) continue;
      const split = id.lastIndexOf('@'), date = id.slice(split + 1);
      if (split < 1 || !validServiceDate(date) || date < oldest) continue;
      const trip = trips.get(id.slice(0, split)), pattern = trip && patterns.get(trip.patternId);
      if (!pattern) continue;
      const day = this.openDay(date);
      if (day.closed.has(id)) continue;
      // Invalid update clocks still need their malformed prediction rows counted.
      day.pending.push({ at: integer(observedAt) && observedAt > 0 && observedAt <= receivedAt ? observedAt : receivedAt,
        id, update, stopIds: pattern.stopIds, omitted, receivedAt });
    }
  }

  pass(event: ArrivalEvent, observation: ObservedArrival, scheduledAt: number, oldest: string, busTag = '') {
    if (event.serviceDate < oldest) return;
    const day = this.openDay(event.serviceDate), id = observation.tripInstanceId;
    if (day.closed.has(id)) return;
    const trip = openTrip(day, id);
    trip.lastPassAt = Math.max(trip.lastPassAt ?? 0, event.arrivedAt);
    let bus = trip.buses.get(busTag);
    if (!bus) trip.buses.set(busTag, bus = { firstAt: event.arrivedAt, stopIds: new Set(), passes: new Map() });
    bus.firstAt = Math.min(bus.firstAt, event.arrivedAt);
    if (bus.passes.has(observation.stopIndex)) return;
    bus.stopIds.add(observation.stopId);
    const candidate = { order: this.passOrder++, stopId: observation.stopId };
    bus.passes.set(observation.stopIndex, candidate);
    const cutoff = observation.notBefore !== undefined && observation.notBefore < event.arrivedAt ? observation.notBefore : undefined;
    const pass: PassAction = { stopKey: estimateStopKey(observation.stopIndex, observation.stopId), event: { arrivedAt: event.arrivedAt, how: event.how },
      route: event.key.route, notBefore: observation.notBefore, notAfter: observation.notAfter, scheduledAt, candidate, cutoff };
    if (cutoff !== undefined) day.pending.push({ at: cutoff, id, pass, freeze: true });
    day.pending.push({ at: event.arrivedAt, id, pass, freeze: false });
  }

  private foldUpdate(trip: EstimateTrip, { at, update, stopIds, omitted, receivedAt }: Extract<EstimateAction, { update: unknown }>) {
    const skips = new Set(Array.isArray(update.skippedStops) ? update.skippedStops : []);
    const validClock = integer(update.observedAt) && update.observedAt > 0 && update.observedAt <= receivedAt;
    if (validClock && update.cancelled === true) {
      trip.stops.clear();
      trip.cancelledAt = at;
    }
    if (validClock) for (const index of skips) {
      if (integer(index) && stopIds[index] !== undefined) trip.stops.delete(estimateStopKey(index, stopIds[index]));
    }
    if (omitted) return;
    const invalid = () => { this.malformedRows++; };
    if (!('predictionRows' in update) && 'predictions' in update && !Array.isArray(update.predictions)) invalid();
    const rows: Iterable<unknown> = 'predictionRows' in update ? readPredictionRows(update.predictionRows, at, invalid)
      : Array.isArray(update.predictions) ? update.predictions : [];
    const preferred = new Map<number, Estimate>();
    for (const row of rows) {
      const prediction = object(row), index = prediction?.stopIndex, time = prediction?.at, kind = prediction?.kind;
      if (!validClock || prediction?.observedAt !== update.observedAt || !integer(index) || stopIds[index] === undefined
        || !integer(time) || time <= 0 || (kind !== 'arrival' && kind !== 'departure')) { invalid(); continue; }
      if (trip.cancelledAt === at || skips.has(index)) continue;
      const prior = preferred.get(index);
      if (!prior || (kind === 'arrival' && prior.kind === 'departure')) preferred.set(index, { at: time, kind });
    }
    for (const [index, estimate] of preferred) {
      const key = estimateStopKey(index, stopIds[index]!);
      const remaining = (estimate.at - at) / 60_000;
      let stop = trip.stops.get(key);
      if (!stop) trip.stops.set(key, stop = { live: { kept: new Map(), latest: remaining }, frozen: new Map() });
      stop.live.latest = remaining;
      const horizon = Math.ceil(remaining);
      if (NJT_HORIZONS.some(n => n === horizon) && !stop.live.kept.has(horizon)) stop.live.kept.set(horizon, estimate);
    }
  }

  private flush(day: EstimateDay, before: number, continuity: Continuity = {}) {
    const ready: EstimateAction[] = [], pending: EstimateAction[] = [];
    // Each trip waits only for its own earlier stop call, so one quiet bus never holds back the rest of the state.
    for (const action of day.pending) (action.at < Math.min(before, continuity[action.id]?.[0] ?? Infinity) ? ready : pending).push(action);
    day.pending = pending;
    // Cutoffs and passes precede updates at the same time. During a GPS bracket a
    // cancellation can still withdraw a kept estimate, but no new estimate qualifies.
    ready.sort((a, b) => a.at - b.at || Number('update' in a) - Number('update' in b));
    for (const action of ready) {
      const trip = openTrip(day, action.id);
      if ('update' in action) { this.foldUpdate(trip, action); continue; }
      const { pass } = action;
      const stop = trip.stops.get(pass.stopKey);
      if (action.freeze) {
        // Keep the trip's live estimates available for other buses' cutoffs. A withdrawal deletes
        // the whole stop state, including any snapshots for passes that have yet to happen.
        if (stop) stop.frozen.set(pass, { ...stop.live, kept: new Map(stop.live.kept) });
        continue;
      }
      const { event, scheduledAt } = pass;
      const snapshot = pass.cutoff === undefined ? stop?.live : stop?.frozen.get(pass);
      stop?.frozen.delete(pass);
      const outcomes = NJT_HORIZONS.map((horizon): EstimateOutcome => {
        const estimate = snapshot?.kept.get(horizon);
        if (estimate) return compareEstimate(event, estimate, scheduledAt, pass.notBefore, pass.notAfter);
        return snapshot === undefined ? 'none' : snapshot.latest > horizon ? 'passed-first' : 'skipped-over';
      });
      pass.candidate.score = { route: pass.route, how: event.how, outcomes,
        brief: outcomes.map(outcome => typeof outcome === 'string' ? outcome : outcome.milliseconds) };
    }
  }

  advance(attempt: number, continuity: Continuity) {
    // Archived observations can precede the poll by up to LIVE_MAX_AGE_MS; a later fix can reveal a
    // pass whose cutoff is another GPS_BRACKET_MS earlier, and PLACE_AGE_MS earlier again since a pass
    // is taken back by the age of its place (CodeRabbit, #755). Hold only this short input window,
    // plus the same trip's earlier explicit stop-call bound still carried by deriveArrivals.
    const before = attempt - LIVE_MAX_AGE_MS - GPS_BRACKET_MS - PLACE_AGE_MS;
    for (const day of this.days.values()) this.flush(day, before, continuity);
  }

  closeDates(oldest: string, vehicles: ReadonlyMap<string, ReadonlyMap<string, string | typeof MULTIPLE_VEHICLES>>) {
    for (const date of new Set([...vehicles.keys(), ...this.days.keys()])) {
      if (date >= oldest) continue;
      const day = this.days.get(date), observations = vehicles.get(date);
      if (day) this.flush(day, Infinity);
      const done = day?.done ?? { passes: [], trips: 0, ofTrips: 0, tripsWithMultipleVehicles: 0 };
      for (const tag of observations?.values() ?? []) if (tag === MULTIPLE_VEHICLES) done.tripsWithMultipleVehicles++;
      for (const trip of day?.trips.values() ?? []) this.finishTrip(done, trip);
      this.completed.set(date, done);
      this.days.delete(date);
    }
  }

  private finishTrip(done: CompletedDay, trip: EstimateTrip) {
    // Only trips that could be scored: the archive also holds every trip outside the corridor.
    if (!trip.buses.size) return;
    done.ofTrips++;
    const ranked = [...trip.buses].filter(([tag]) => tag).sort(([aTag, a], [bTag, b]) =>
      b.stopIds.size - a.stopIds.size || a.firstAt - b.firstAt || aTag.localeCompare(bTag, 'en'));
    const [winner, second] = ranked;
    if (second && second[1].stopIds.size >= SECOND_BUS_MIN_STOPS) { done.trips++; return; }
    // Busless passes supply stops without a selected pass. Preserve first-report precedence
    // for overlapping stops on a trip with at most one bus producing tagged passes.
    const selected = new Map(winner?.[1].passes);
    for (const [index, candidate] of trip.buses.get('')?.passes ?? []) {
      const chosen = selected.get(index);
      if (!chosen || (!second && candidate.order < chosen.order)) selected.set(index, candidate);
    }
    for (const { score } of selected.values()) if (score) done.passes.push(score);
  }

  /** Score the trips of an open day that are over and let go of them, so a day under way never holds all its trips.
   *  A trip with something still waiting stays. Anything heard about a closed trip later is left out. */
  closeTrips(date: string, over: (id: string, lastPassAt: number | undefined) => boolean) {
    const day = this.openDay(date), waiting = new Set(day.pending.map(({ id }) => id));
    for (const [id, trip] of day.trips) {
      if (waiting.has(id) || !over(id, trip.lastPassAt)) continue;
      this.finishTrip(day.done, trip);
      day.trips.delete(id);
      day.closed.add(id);
    }
  }

  /** Counts of one closed service day, by route and lead time. Only a pass between two GPS fixes counts. */
  dayCounts(date: string): EstimateDayCounts {
    return countsOf(this.completed.get(date));
  }

  /** An open day, to go on with later. `restore` of it gives the same counts as never having stopped. */
  save(date: string): SavedEstimateDay {
    const day = this.openDay(date), passes = new Map<number, SavedPass>(), lists = new Map<string, number>(), stopLists: (readonly string[])[] = [];
    const keep = (pass: PassAction) => {
      const { candidate: { order }, event: { arrivedAt, how } } = pass;
      if (!passes.has(order)) passes.set(order, [order, pass.stopKey, pass.route, how ?? null, arrivedAt,
        pass.notBefore ?? null, pass.notAfter ?? null, pass.scheduledAt, pass.cutoff ?? null]);
      return order;
    };
    const listOf = (stopIds: readonly string[]) => {
      const key = stopIds.join('\n');
      let at = lists.get(key);
      if (at === undefined) { lists.set(key, at = stopLists.length); stopLists.push(stopIds); }
      return at;
    };
    const snapshot = ({ kept, latest }: EstimateSnapshot): SavedSnapshot => [latest, [...kept].map(([horizon, { at, kind }]) => [horizon, at, kind])];
    return { v: 1, date, order: this.passOrder, closed: [...day.closed], counts: countsOf(day.done),
      pending: day.pending.map(action => 'update' in action
        ? [action.at, action.id, action.update, listOf(action.stopIds), action.omitted ? 1 : 0, action.receivedAt]
        : [action.at, action.id, keep(action.pass), action.freeze ? 1 : 0]),
      trips: [...day.trips].map(([id, trip]) => [id, trip.cancelledAt ?? null, trip.lastPassAt ?? null,
        [...trip.stops].map(([key, { live, frozen }]) => frozen.size
          ? [key, snapshot(live), [...frozen].map(([pass, held]) => [keep(pass), snapshot(held)])] : [key, snapshot(live)]),
        [...trip.buses].map(([tag, bus]) => [tag, bus.firstAt, [...bus.passes].map(([index, { order, stopId, score }]) =>
          score?.how === 'between-fixes' ? [index, stopId, order, score.route, ...score.brief] : [index, stopId, order])])]),
      passes: [...passes.values()], stopLists };
  }

  static restore(saved: SavedEstimateDay): EstimateReplay {
    const replay = new EstimateReplay(), day = replay.openDay(saved.date), candidates = new Map<number, Candidate>();
    replay.passOrder = saved.order;
    const snapshot = ([latest, kept]: SavedSnapshot): EstimateSnapshot => ({ latest, kept: new Map(kept.map(([horizon, at, kind]) => [horizon, { at, kind }])) });
    day.closed = new Set(saved.closed);
    day.done = { passes: [], trips: saved.counts.trips, ofTrips: saved.counts.ofTrips, tripsWithMultipleVehicles: 0, counts: saved.counts.routes };
    for (const [id, , , , buses] of saved.trips) {
      const trip = openTrip(day, id);
      for (const [tag, firstAt, passes] of buses) trip.buses.set(tag, { firstAt, stopIds: new Set(passes.map(([, stopId]) => stopId)),
        passes: new Map(passes.map(([index, stopId, order, route, ...brief]) => {
          const candidate: Candidate = { order, stopId, ...(route === undefined ? {} : { score: { route, how: 'between-fixes', brief } }) };
          candidates.set(order, candidate);
          return [index, candidate];
        })) });
    }
    const actions = new Map(saved.passes.map(([order, stopKey, route, how, arrivedAt, notBefore, notAfter, scheduledAt, cutoff]): [number, PassAction] =>
      [order, { stopKey, route, event: { arrivedAt, how: how ?? undefined }, notBefore: notBefore ?? undefined, notAfter: notAfter ?? undefined,
        scheduledAt, candidate: candidates.get(order)!, cutoff: cutoff ?? undefined }]));
    for (const [id, cancelledAt, lastPassAt, stops] of saved.trips) {
      const trip = openTrip(day, id);
      if (cancelledAt !== null) trip.cancelledAt = cancelledAt;
      if (lastPassAt !== null) trip.lastPassAt = lastPassAt;
      for (const [key, live, frozen = []] of stops) trip.stops.set(key, { live: snapshot(live),
        frozen: new Map(frozen.map(([pass, held]) => [actions.get(pass)!, snapshot(held)])) });
    }
    day.pending = saved.pending.map((action): EstimateAction => action.length === 4
      ? { at: action[0], id: action[1], pass: actions.get(action[2])!, freeze: action[3] === 1 }
      : { at: action[0], id: action[1], update: action[2], stopIds: saved.stopLists[action[3]]!, omitted: action[4] === 1, receivedAt: action[5] });
    return replay;
  }

  report(covered: ReadonlySet<string>, routes: readonly string[]) {
    const passes: EstimatePass[] = [];
    const estimateRoutes = new Set(routes);
    let trips = 0, ofTrips = 0, tripsWithMultipleVehicles = 0;
    for (const day of this.completed.values()) tripsWithMultipleVehicles += day.tripsWithMultipleVehicles;
    const multiVehicleTripsByServiceDay = Object.fromEntries([...covered].sort().map(date => {
      const day = this.completed.get(date);
      if (day) {
        trips += day.trips;
        ofTrips += day.ofTrips;
        for (const pass of day.passes) {
          passes.push(pass);
          estimateRoutes.add(pass.route);
        }
      }
      return [isoDate(date), tripShare(day?.trips ?? 0, day?.ofTrips ?? 0)];
    }));
    const sortedRoutes = [...estimateRoutes].sort();
    const score = (list: readonly EstimatePass[]) => Object.fromEntries(NJT_HORIZONS.map((n, i) => [n, scoreNjtEstimates(list.map(p => {
      if (!p.outcomes) throw new Error('A day restored from a save has counts only.');
      return p.outcomes[i]!;
    }))]));
    const group = (list: readonly EstimatePass[]) => {
      const byRoute = new Map(sortedRoutes.map(route => [route, [] as EstimatePass[]]));
      for (const pass of list) byRoute.get(pass.route)!.push(pass);
      return { allRoutes: score(list), byRoute: Object.fromEntries([...byRoute].map(([route, group]) => [route, score(group)])) };
    };
    return { malformedRows: this.malformedRows, omittedBatches: this.omittedBatches, multiVehicleTripsExcluded: trips, tripsWithMultipleVehicles,
      multiVehicleTrips: tripShare(trips, ofTrips), multiVehicleTripsByServiceDay,
      betweenFixes: group(passes.filter(pass => pass.how === 'between-fixes')),
      atStop: group(passes.filter(pass => pass.how === 'at-stop')),
      // Neither: a pass from NJ Transit's own stop call, so the three groups add up to `all`.
      stopCall: group(passes.filter(pass => pass.how !== 'between-fixes' && pass.how !== 'at-stop')), all: group(passes) };
  }
}
