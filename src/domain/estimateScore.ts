import type { ArrivalEvent, Continuity } from './arrivalConfidence';
import { byId } from './datasetIndex';
import { readPredictionRows } from './earlierBuses';
import { compareEstimate, NJT_HORIZONS, scoreNjtEstimates, type EstimateOutcome, type ObservedArrival } from './etaBacktest';
import { GPS_BRACKET_MS } from './gpsArrivals';
import { integer, object } from './guards';
import { LIVE_MAX_AGE_MS, type LivePrediction } from './liveBus';
import { validServiceDate } from './time';
import type { Dataset } from './types';

export const MULTIPLE_VEHICLES = Symbol('multiple-vehicles');

type Estimate = Pick<LivePrediction, 'at' | 'kind'>;
interface OpenStop { kept: Map<number, Estimate>; latest?: number; frozen?: boolean }
interface EstimatePass { route: string; how: ArrivalEvent['how']; outcomes: EstimateOutcome[] }
interface EstimateTrip { stops: Map<string, OpenStop | null>; passes: EstimatePass[]; cancelledAt?: number }
type EstimateAction = { at: number; id: string } & (
  { update: Record<string, unknown>; stopIds: readonly string[]; omitted: boolean; receivedAt: number }
  | { stopKey: string; event: ArrivalEvent; observation: ObservedArrival; scheduledAt: number }
  | { stopKey: string });

const estimateStopKey = (index: number, stopId: string) => JSON.stringify([index, stopId]);

function invalidateEstimate(trip: EstimateTrip, key: string) {
  const stop = trip.stops.get(key);
  if (stop?.frozen) {
    stop.kept.clear();
    delete stop.latest;
  } else if (stop) trip.stops.delete(key);
}

export class EstimateReplay {
  private readonly days = new Map<string, { pending: EstimateAction[]; trips: Map<string, EstimateTrip> }>();
  private readonly completed = new Map<string, EstimatePass[]>();
  private readonly multiVehicleTrips = new Map<string, number>();
  private malformedRows = 0;
  private omittedBatches = 0;

  private queue(date: string, action: EstimateAction) {
    if (!this.days.has(date)) this.days.set(date, { pending: [], trips: new Map() });
    this.days.get(date)!.pending.push(action);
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
      this.queue(date, { at: integer(observedAt) && observedAt > 0 && observedAt <= receivedAt ? observedAt : receivedAt,
        id, update, stopIds: pattern.stopIds, omitted, receivedAt });
    }
  }

  pass(event: ArrivalEvent, observation: ObservedArrival, scheduledAt: number, oldest: string) {
    if (event.serviceDate < oldest) return;
    const id = observation.tripInstanceId, stopKey = estimateStopKey(observation.stopIndex, observation.stopId);
    if (observation.notBefore !== undefined && observation.notBefore < event.arrivedAt) {
      this.queue(event.serviceDate, { at: observation.notBefore, id, stopKey });
    }
    this.queue(event.serviceDate, { at: event.arrivedAt, id, stopKey, event, observation, scheduledAt });
  }

  private foldUpdate(trip: EstimateTrip, { at, update, stopIds, omitted, receivedAt }: Extract<EstimateAction, { update: unknown }>) {
    const skips = new Set(Array.isArray(update.skippedStops) ? update.skippedStops : []);
    const validClock = integer(update.observedAt) && update.observedAt > 0 && update.observedAt <= receivedAt;
    if (validClock && update.cancelled === true) {
      for (const key of trip.stops.keys()) invalidateEstimate(trip, key);
      trip.cancelledAt = at;
    }
    if (validClock) for (const index of skips) {
      if (integer(index) && stopIds[index] !== undefined) invalidateEstimate(trip, estimateStopKey(index, stopIds[index]));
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
      const key = estimateStopKey(index, stopIds[index]!), state = trip.stops.get(key);
      if (state === null || state?.frozen) continue;
      const remaining = (estimate.at - at) / 60_000;
      const stop = state ?? { kept: new Map<number, Estimate>(), latest: remaining };
      stop.latest = remaining;
      const horizon = Math.ceil(remaining);
      if (NJT_HORIZONS.some(n => n === horizon) && !stop.kept.has(horizon)) stop.kept.set(horizon, estimate);
      trip.stops.set(key, stop);
    }
  }

  private flush(day: { pending: EstimateAction[]; trips: Map<string, EstimateTrip> }, before: number, continuity: Continuity = {}) {
    const ready: EstimateAction[] = [], pending: EstimateAction[] = [];
    // Each trip waits only for its own earlier stop call, so one quiet bus never holds back the rest of the state.
    for (const action of day.pending) (action.at < Math.min(before, continuity[action.id]?.[0] ?? Infinity) ? ready : pending).push(action);
    day.pending = pending;
    // Cutoffs and passes precede updates at the same time. During a GPS bracket a
    // cancellation can still withdraw a kept estimate, but no new estimate qualifies.
    ready.sort((a, b) => a.at - b.at || Number('update' in a) - Number('update' in b));
    for (const action of ready) {
      const trip: EstimateTrip = day.trips.get(action.id) ?? { stops: new Map(), passes: [] };
      day.trips.set(action.id, trip);
      if ('update' in action) { this.foldUpdate(trip, action); continue; }
      const stop = trip.stops.get(action.stopKey);
      if (!('event' in action)) {
        if (stop !== null) trip.stops.set(action.stopKey, { ...stop, kept: stop?.kept ?? new Map(), frozen: true });
        continue;
      }
      const { event, observation, scheduledAt } = action;
      const outcomes = NJT_HORIZONS.map((horizon): EstimateOutcome => {
        const estimate = stop?.kept.get(horizon);
        if (estimate) return compareEstimate(event, estimate, scheduledAt, observation.notBefore, observation.notAfter);
        return stop?.latest === undefined ? 'none' : stop.latest > horizon ? 'passed-first' : 'skipped-over';
      });
      trip.passes.push({ route: event.key.route, how: event.how, outcomes });
      trip.stops.set(action.stopKey, null);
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
    for (const [date, buses] of vehicles) {
      if (date < oldest) this.multiVehicleTrips.set(date, [...buses.values()].filter(vehicle => vehicle === MULTIPLE_VEHICLES).length);
    }
    for (const [date, day] of this.days) {
      if (date >= oldest) continue;
      this.flush(day, Infinity);
      const passes: EstimatePass[] = [];
      for (const [id, trip] of day.trips) {
        if (vehicles.get(date)?.get(id) !== MULTIPLE_VEHICLES) for (const pass of trip.passes) passes.push(pass);
      }
      if (passes.length) this.completed.set(date, passes);
      this.days.delete(date);
    }
  }

  report(covered: ReadonlySet<string>, routes: readonly string[]) {
    const passes = [...this.completed].flatMap(([date, list]) => covered.has(date) ? list : []);
    const multiVehicleTripsExcluded = [...this.multiVehicleTrips].reduce((sum, [date, count]) => sum + (covered.has(date) ? count : 0), 0);
    const score = (list: readonly EstimatePass[]) => Object.fromEntries(NJT_HORIZONS.map((n, i) => [n, scoreNjtEstimates(list.map(p => p.outcomes[i]!))]));
    const group = (list: readonly EstimatePass[]) => {
      const byRoute = new Map(routes.map(route => [route, [] as EstimatePass[]]));
      for (const pass of list) byRoute.get(pass.route)!.push(pass);
      return { allRoutes: score(list), byRoute: Object.fromEntries([...byRoute].map(([route, group]) => [route, score(group)])) };
    };
    return { malformedRows: this.malformedRows, omittedBatches: this.omittedBatches, multiVehicleTripsExcluded,
      betweenFixes: group(passes.filter(pass => pass.how === 'between-fixes')),
      atStop: group(passes.filter(pass => pass.how === 'at-stop')),
      // Neither: a pass from NJ Transit's own stop call, so the three groups add up to `all`.
      stopCall: group(passes.filter(pass => pass.how !== 'between-fixes' && pass.how !== 'at-stop')), all: group(passes) };
  }
}
