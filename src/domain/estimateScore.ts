import { isoDate, type ArrivalEvent, type Continuity } from './arrivalConfidence';
import { byId } from './datasetIndex';
import { readPredictionRows } from './earlierBuses';
import { compareEstimate, NJT_HORIZONS, scoreNjtEstimates, type EstimateOutcome, type ObservedArrival } from './etaBacktest';
import { GPS_BRACKET_MS } from './gpsArrivals';
import { integer, object } from './guards';
import { LIVE_MAX_AGE_MS, type LivePrediction } from './liveBus';
import { validServiceDate } from './time';
import type { Dataset } from './types';

export const MULTIPLE_VEHICLES = Symbol('multiple-vehicles');
export const SECOND_BUS_MIN_STOPS = 5;

type Estimate = Pick<LivePrediction, 'at' | 'kind'>;
interface EstimateSnapshot { kept: Map<number, Estimate>; latest: number }
interface OpenStop { live: EstimateSnapshot; frozen: Map<PassAction, EstimateSnapshot> }
interface EstimatePass { route: string; how: ArrivalEvent['how']; outcomes: EstimateOutcome[] }
interface Candidate { order: number; score?: EstimatePass }
interface EstimateBus { firstAt: number; stopIds: Set<string>; passes: Map<number, Candidate> }
interface EstimateTrip { stops: Map<string, OpenStop>; buses: Map<string, EstimateBus>; cancelledAt?: number }
interface PassAction { stopKey: string; event: ArrivalEvent; observation: ObservedArrival; scheduledAt: number; candidate: Candidate; cutoff?: number }
type EstimateAction = { at: number; id: string } & (
  { update: Record<string, unknown>; stopIds: readonly string[]; omitted: boolean; receivedAt: number }
  | { pass: PassAction; freeze: boolean });
interface EstimateDay { pending: EstimateAction[]; trips: Map<string, EstimateTrip> }
interface CompletedDay { passes: EstimatePass[]; trips: number; ofTrips: number; tripsWithMultipleVehicles: number }

const estimateStopKey = (index: number, stopId: string) => JSON.stringify([index, stopId]);
const tripShare = (trips: number, ofTrips: number) => ({ trips, ofTrips, share: ofTrips ? trips / ofTrips : null });

function openTrip(day: EstimateDay, id: string) {
  let trip = day.trips.get(id);
  if (!trip) day.trips.set(id, trip = { stops: new Map(), buses: new Map() });
  return trip;
}

export class EstimateReplay {
  private readonly days = new Map<string, EstimateDay>();
  private readonly completed = new Map<string, CompletedDay>();
  private passOrder = 0;
  private malformedRows = 0;
  private omittedBatches = 0;

  private openDay(date: string) {
    let day = this.days.get(date);
    if (!day) this.days.set(date, day = { pending: [], trips: new Map() });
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
      // Invalid update clocks still need their malformed prediction rows counted.
      this.openDay(date).pending.push({ at: integer(observedAt) && observedAt > 0 && observedAt <= receivedAt ? observedAt : receivedAt,
        id, update, stopIds: pattern.stopIds, omitted, receivedAt });
    }
  }

  pass(event: ArrivalEvent, observation: ObservedArrival, scheduledAt: number, oldest: string, busTag = '') {
    if (event.serviceDate < oldest) return;
    const day = this.openDay(event.serviceDate), id = observation.tripInstanceId;
    const trip = openTrip(day, id);
    let bus = trip.buses.get(busTag);
    if (!bus) trip.buses.set(busTag, bus = { firstAt: event.arrivedAt, stopIds: new Set(), passes: new Map() });
    bus.firstAt = Math.min(bus.firstAt, event.arrivedAt);
    bus.stopIds.add(observation.stopId);
    if (bus.passes.has(observation.stopIndex)) return;
    const candidate = { order: this.passOrder++ };
    bus.passes.set(observation.stopIndex, candidate);
    const cutoff = observation.notBefore !== undefined && observation.notBefore < event.arrivedAt ? observation.notBefore : undefined;
    const pass: PassAction = { stopKey: estimateStopKey(observation.stopIndex, observation.stopId), event, observation, scheduledAt, candidate, cutoff };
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
      const { event, observation, scheduledAt } = pass;
      const snapshot = pass.cutoff === undefined ? stop?.live : stop?.frozen.get(pass);
      stop?.frozen.delete(pass);
      const outcomes = NJT_HORIZONS.map((horizon): EstimateOutcome => {
        const estimate = snapshot?.kept.get(horizon);
        if (estimate) return compareEstimate(event, estimate, scheduledAt, observation.notBefore, observation.notAfter);
        return snapshot === undefined ? 'none' : snapshot.latest > horizon ? 'passed-first' : 'skipped-over';
      });
      pass.candidate.score = { route: event.key.route, how: event.how, outcomes };
    }
  }

  advance(attempt: number, continuity: Continuity) {
    // Archived observations can precede the poll by up to LIVE_MAX_AGE_MS; a later fix can reveal a
    // pass whose cutoff is another GPS_BRACKET_MS earlier. Hold only this short input window,
    // plus the same trip's earlier explicit stop-call bound still carried by deriveArrivals.
    const before = attempt - LIVE_MAX_AGE_MS - GPS_BRACKET_MS;
    for (const day of this.days.values()) this.flush(day, before, continuity);
  }

  closeDates(oldest: string, vehicles: ReadonlyMap<string, ReadonlyMap<string, string | typeof MULTIPLE_VEHICLES>>) {
    for (const date of new Set([...vehicles.keys(), ...this.days.keys()])) {
      if (date >= oldest) continue;
      const day = this.days.get(date), observations = vehicles.get(date);
      if (day) this.flush(day, Infinity);
      const passes: EstimatePass[] = [];
      let trips = 0, ofTrips = 0, tripsWithMultipleVehicles = 0;
      for (const tag of observations?.values() ?? []) if (tag === MULTIPLE_VEHICLES) tripsWithMultipleVehicles++;
      for (const trip of day?.trips.values() ?? []) {
        // Only trips that could be scored: the archive also holds every trip outside the corridor.
        if (!trip.buses.size) continue;
        ofTrips++;
        const ranked = [...trip.buses].filter(([tag]) => tag).sort(([aTag, a], [bTag, b]) =>
          b.stopIds.size - a.stopIds.size || a.firstAt - b.firstAt || aTag.localeCompare(bTag, 'en'));
        const [winner, second] = ranked;
        if (second && second[1].stopIds.size >= SECOND_BUS_MIN_STOPS) { trips++; continue; }
        // Busless passes supply stops without a selected pass. Preserve first-report precedence
        // for overlapping stops on a trip with at most one bus producing tagged passes.
        const selected = new Map(winner?.[1].passes);
        for (const [index, candidate] of trip.buses.get('')?.passes ?? []) {
          const chosen = selected.get(index);
          if (!chosen || (!second && candidate.order < chosen.order)) selected.set(index, candidate);
        }
        for (const { score } of selected.values()) if (score) passes.push(score);
      }
      this.completed.set(date, { passes, trips, ofTrips, tripsWithMultipleVehicles });
      this.days.delete(date);
    }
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
    const score = (list: readonly EstimatePass[]) => Object.fromEntries(NJT_HORIZONS.map((n, i) => [n, scoreNjtEstimates(list.map(p => p.outcomes[i]!))]));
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
