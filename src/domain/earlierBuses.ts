import { onCorridorLine } from './corridor';
import { isServiceActive, lockableTrips, tripArrivalAt, tripTimeAt } from './schedule';
import { addDays, localHour, localYmd } from './time';
import { validServiceDate, type LivePrediction } from './liveBus';
import type { Dataset, Departure, Pattern, Trip } from './types';
import { boardIndex, placeIndex, samePlace } from './place';
import { GPS_CONTINUITY_MS, busTag, gpsPasses, placeAgeOn, sooner, standInPositions, stopsKey, validFix, type GpsCarry, type GpsFix } from './gpsArrivals';
import { onTripRun } from './tripProgress';
import { hasCoordinates } from './direction';
import { TERMINAL_ARRIVALS, terminalArrival, type TerminalCarry } from './terminalArrival';

export interface EarlierQuery { route: string; stop: string; direction: 0 | 1 }
export interface EarlierTime {
  scheduledAt: number | null;
  /** 'gps' is a first stopped sample; 'gps-estimate' is a stop pass worked out from GPS positions
   * (docs/plans/2026-12-03-gps-arrivals.md), shown as approximate. */
  evidence: { at: number; sourceAt: number; kind: 'gps' | 'gps-estimate' | 'prediction'; minutesLate: number | null } | null;
}
export interface EarlierBus {
  route: string; direction: 0 | 1; stop: EarlierTime; portAuthority: EarlierTime | null;
  /** Timetable boarding time, used only to order and key rows, never shown (CodeRabbit #281): an estimated stop's
   * shown time is null, and keying on its live evidence would replace an open row whenever a prediction moves. */
  order?: number;
}
export interface EarlierAnswer {
  v: 1; query: EarlierQuery; generatedAt: number; coverageStart: number; through: number; gap: boolean; items: EarlierBus[];
}
/** Private projection. No vehicle IDs or coordinates, even here. Never serialize it into a public answer. */
export interface EarlierTrip {
  progress?: [number, number];
  /** observedAt of the newest cancellation: a prediction from that same update never revives the trip. */
  cancelledAt?: number;
  gps: Record<string, number>;
  /** Stop passes estimated from GPS positions, by stop index. */
  est?: Record<string, number>;
  /** gpsPasses carry of each bus reporting the trip, by `busTag`: a time, a position along the trip and the highest
   * stop counted. Never coordinates. */
  fixes?: Record<string, GpsCarry>;
  /** The same for a bus on its way into Port Authority: times and one flag (`terminalArrival.ts`). */
  terminal?: Record<string, TerminalCarry>;
  /** The one carry kept before buses were told apart (Dec 2026); the first bus seen takes it over. */
  fix?: GpsCarry;
  predictions: Record<string, LivePrediction>;
  updatedAt?: number;
  /** `runKey` of the trip this row's stop indexes belong to, so the row can outlive a schedule switch. */
  run?: string;
}
export interface EarlierState {
  v: 1; context: string; checkpoint: number; coverageStart: number; through: number; gap: boolean;
  trips: Record<string, EarlierTrip>;
}

export function* readPredictionRows(rows: unknown, observedAt: number, invalid?: () => void): Iterable<LivePrediction> {
  if (!Array.isArray(rows)) { invalid?.(); return; }
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 3) { invalid?.(); continue; }
    const [stopIndex, seconds, kind01] = row;
    if (!Number.isSafeInteger(stopIndex) || !Number.isSafeInteger(seconds) || (kind01 !== 0 && kind01 !== 1)) { invalid?.(); continue; }
    yield { stopIndex, kind: kind01 === 0 ? 'arrival' : 'departure', at: observedAt + seconds * 1000, observedAt };
  }
}

export function parseEarlierQuery(params: URLSearchParams, ds: Dataset): EarlierQuery | undefined {
  if ([...params.keys()].length !== 3 || !['route', 'stop', 'direction'].every(k => params.getAll(k).length === 1)) return;
  const route = params.get('route')!, stop = params.get('stop')!, direction = params.get('direction');
  if (!onCorridorLine(route) || !['0', '1'].includes(direction!)) return;
  const routes = new Set(ds.routes.filter(r => r.shortName === route).map(r => r.id));
  if (!ds.patterns.some(p => routes.has(p.routeId) && p.directionId === Number(direction) && placeIndex(ds, p, stop) >= 0)) return;
  return { route, stop, direction: Number(direction) as 0 | 1 };
}

function dropStopPredictions(row: EarlierTrip, index: number) {
  delete row.predictions[`${index}:arrival`];
  delete row.predictions[`${index}:departure`];
}

export function createEarlierDomain(ds: Dataset) {
  const trips = new Map(ds.trips.map(t => [t.id, t])), patterns = new Map(ds.patterns.map(p => [p.id, p]));
  const routes = new Map(ds.routes.map(r => [r.id, r]));
  const stopById = new Map(ds.stops.map(s => [s.id, s]));
  const pabt = new Set(ds.stops.filter(s => s.terminal === 'PABT').map(s => s.id));
  function match(id: string): { trip: Trip; pattern: Pattern; date: string; route: string } | undefined {
    const at = id.lastIndexOf('@'), date = id.slice(at + 1), trip = trips.get(id.slice(0, at));
    const pattern = trip && patterns.get(trip.patternId), route = pattern && routes.get(pattern.routeId);
    if (!trip || !pattern || !route || !onCorridorLine(route.shortName) || !validServiceDate(date)
      || !ds.calendars[trip.serviceId] || !isServiceActive(ds.calendars[trip.serviceId]!, date)) return;
    return { trip, pattern, date, route: route.shortName };
  }
  /** The whole trip (route, direction, stops, times, pickup rules) without its schedule's own IDs, in one short key: the
   * same key in another schedule means the same run. */
  function runKey(id: string): string | undefined {
    const m = match(id);
    return m && stopsKey([JSON.stringify([{ ...m.pattern, id: '', routeId: m.route }, { ...m.trip, patternId: '', serviceId: '' }])]);
  }
  /** Mark each row with its run, for `carryOver` after a schedule switch. */
  function stamp(rows: EarlierState['trips']) {
    for (const [id, row] of Object.entries(rows)) row.run ??= runKey(id);
  }
  /** Rows saved under another schedule that are the same run in this one. A trip that changed is left
   * out: its stop numbers may mean other stops here. Position carries start over, since a stop may have moved. */
  function carryOver(rows: EarlierState['trips']): EarlierState['trips'] {
    return Object.fromEntries(Object.entries(rows).flatMap(([id, row]) => {
      if (row.run === undefined || row.run !== runKey(id)) return [];
      const kept = { ...row };
      delete kept.fix; delete kept.fixes; delete kept.terminal;
      return [[id, kept]];
    }));
  }
  function keepAt(now: number) {
    const tz = ds.meta.timezone;
    const today = localYmd(now, tz), yesterday = addDays(today, -1), tomorrow = addDays(today, 1);
    return (id: string) => {
      const m = match(id);
      if (!m || m.date < yesterday || m.date > tomorrow) return;
      // On spring-forward eve, tomorrow's GTFS service can start before local midnight.
      if (m.date === tomorrow && localYmd(tripTimeAt(ds, m.trip, m.date, 0), tz) !== today) return;
      return m;
    };
  }
  /** Return retained evidence without mutating the input; yesterday's service may run overnight. After 3 a.m.
   * Eastern, a trip from yesterday stays only if it reported today or its schedule still runs into today:
   * answer() can no longer list the others, and keeping a full day of them would pass EARLIER_MAX_TRIPS once Dale
   * covers 38 lines (Neon #424 P2.1). The cutoff is the local clock hour, so clock-change days keep 3 a.m.
   * (CodeRabbit #424). */
  function prune(rows: EarlierState['trips'], through: number): EarlierState['trips'] {
    const keep = keepAt(through), tz = ds.meta.timezone, today = localYmd(through, tz);
    const grace = localHour(through, tz) < 3;
    // answer() lists a trip whose scheduled boarding is today even if the bus left early, before midnight; the
    // last scheduled call is the latest boarding any rider can have (CodeRabbit #424).
    const runsToday = (m: { trip: Trip; pattern: Pattern; date: string }) =>
      localYmd(tripTimeAt(ds, m.trip, m.date, m.pattern.stopIds.length - 1), tz) === today;
    const reportedToday = (row: EarlierTrip) => [row.progress?.[0], row.updatedAt, row.cancelledAt, row.fix?.[0], ...Object.values(row.fixes ?? {}).map(c => c[0]),
      ...Object.values(row.gps), ...Object.values(row.est ?? {}), ...Object.values(row.predictions).map(p => p.observedAt)]
      .some(at => typeof at === 'number' && Number.isFinite(at) && localYmd(at, tz) === today);
    return Object.fromEntries(Object.entries(rows).filter(([id, row]) => {
      const m = keep(id);
      return m && (m.date >= today || grace || reportedToday(row) || runsToday(m));
    }));
  }
  /** `pruneAfter` false lets a replay of stored batches prune once at the end (CodeRabbit #424): pruning after each
   * batch by the processing clock dropped late-night evidence that a later batch in the same replay reports again. */
  function fold(state: EarlierState, raw: unknown, now: number, pruneAfter = true) {
    const batch = raw as { records?: { observation?: { tripInstanceId?: string; vehicleId?: string; observedAt?: number; lat?: number; lon?: number; stopCall?: { status: string; stopIndex: number; stopId: string } } }[];
      tripChanges?: { tripInstanceId: string; observedAt: number; cancelled?: boolean; skippedStops?: number[]; predictions?: LivePrediction[]; predictionRows?: unknown }[] };
    const keep = keepAt(now);
    const validAt = (at: unknown): at is number => typeof at === 'number' && Number.isSafeInteger(at) && at > 0 && at <= now;
    const fixes = new Map<string, Map<string, GpsFix[]>>();
    // The second feed's positions go on with buses the main feed left out (it drops them at midnight).
    const standIns = standInPositions(raw).map(o => ({ observation: { ...o, stopCall: undefined } }));
    for (const r of [...batch.records ?? [], ...standIns]) {
      const o = r.observation, call = o?.stopCall;
      if (o && typeof o.tripInstanceId === 'string' && validAt(o.observedAt) && validFix({ lat: o.lat, lon: o.lon })) {
        const id = o.tripInstanceId, bus = busTag(o.vehicleId), buses = fixes.get(id) ?? new Map<string, GpsFix[]>(), list = buses.get(bus) ?? [];
        list.push({ at: o.observedAt, lat: o.lat as number, lon: o.lon as number }); buses.set(bus, list); fixes.set(id, buses);
      }
      if (!o || typeof o.tripInstanceId !== 'string' || !validAt(o.observedAt) || !call || call.status !== 'stopped_at') continue;
      const m = keep(o.tripInstanceId);
      // A malformed call (missing stop ID, impossible index) never moves progress (Neon BONUS Nov24).
      if (!m || !Number.isSafeInteger(call.stopIndex) || typeof call.stopId !== 'string' || m.pattern.stopIds[call.stopIndex] !== call.stopId) continue;
      const row = state.trips[o.tripInstanceId] ??= { gps: {}, predictions: {} };
      row.gps[call.stopIndex] = Math.min(row.gps[call.stopIndex] ?? Infinity, o.observedAt);
      dropStopPredictions(row, call.stopIndex);
      if (!row.progress || call.stopIndex > row.progress[1] || (call.stopIndex === row.progress[1] && o.observedAt > row.progress[0]))
        row.progress = [o.observedAt, call.stopIndex];
    }
    // NJ Transit never sends STOPPED_AT, so most passes come from positions. The carry holds no coordinates.
    // Each bus reporting a trip is followed on its own, and the first one at a stop counts.
    for (const [id, buses] of fixes) {
      const m = keep(id); if (!m) continue;
      const line = m.pattern.stopIds.map(s => stopById.get(s));
      const startsAt = tripTimeAt(ds, m.trip, m.date, 0), endsAt = tripTimeAt(ds, m.trip, m.date, line.length - 1);
      const onRun = [...buses].map(([bus, seen]) => [bus, seen.filter(f => onTripRun(f, startsAt, endsAt, line.at(-1)))] as const)
        .filter(([, list]) => list.length);
      // A bus only waiting for the trip saves nothing: it would take a place another trip needs.
      if (!onRun.length) continue;
      const row = state.trips[id] ??= { gps: {}, predictions: {} }, saved: Record<string, GpsCarry> = { ...row.fixes };
      for (const [bus, list] of onRun) {
        const r = gpsPasses(line, list, saved[bus] ?? row.fix);
        delete row.fix;
        if (r.carry) saved[bus] = r.carry;
        for (const pass of r.passes.map(p => sooner(p, placeAgeOn(m.date)))) {
          const est = row.est ??= {};
          est[pass.stopIndex] = Math.min(est[pass.stopIndex] ?? Infinity, pass.at);
          dropStopPredictions(row, pass.stopIndex);
          if (!row.progress || pass.stopIndex > row.progress[1]) row.progress = [pass.at, pass.stopIndex];
        }
      }
      // By the reports' own time, not the clock: a replay reads batches that are hours old.
      const newest = Math.max(...onRun.flatMap(([, list]) => list.map(f => f.at)));
      const kept = Object.entries(saved).filter(([, c]) => newest - c[0] <= GPS_CONTINUITY_MS);
      if (kept.length) row.fixes = Object.fromEntries(kept); else delete row.fixes;
    }
    if (TERMINAL_ARRIVALS) terminalPasses(state, fixes, keep);
    for (const u of batch.tripChanges ?? []) {
      if (typeof u.tripInstanceId !== 'string' || !validAt(u.observedAt)) continue;
      const m = keep(u.tripInstanceId); if (!m) continue;
      const row = state.trips[u.tripInstanceId] ??= { gps: {}, predictions: {} };
      if (u.observedAt < (row.updatedAt ?? 0)) continue;
      row.updatedAt = u.observedAt;
      // Cancellation/skips invalidate predictions, never observations. Missing reports do neither.
      if (u.cancelled) { row.predictions = {}; row.cancelledAt = u.observedAt; continue; }
      if (u.observedAt === row.cancelledAt) continue;
      for (const index of u.skippedStops ?? []) dropStopPredictions(row, index);
      const predictions = 'predictionRows' in u ? readPredictionRows(u.predictionRows, u.observedAt) : u.predictions ?? [];
      for (const p of predictions) {
        if (!Number.isSafeInteger(p.stopIndex) || !m.pattern.stopIds[p.stopIndex] || !['arrival', 'departure'].includes(p.kind)
          || !validAt(p.observedAt) || p.observedAt !== u.observedAt || !Number.isSafeInteger(p.at) || p.at <= 0 || (u.skippedStops ?? []).includes(p.stopIndex)) continue;
        if (row.gps[p.stopIndex] !== undefined || row.est?.[p.stopIndex] !== undefined) continue;
        const key = `${p.stopIndex}:${p.kind}`;
        if (p.observedAt > (row.predictions[key]?.observedAt ?? 0)) row.predictions[key] = { stopIndex: p.stopIndex, kind: p.kind, at: p.at, observedAt: p.observedAt };
      }
    }
    if (pruneAfter) state.trips = prune(state.trips, now);
  }
  /** When a bus reached Port Authority, where it loses GPS before its last stop. Also for a bus this batch does not report:
   * its silence is the evidence. */
  function terminalPasses(state: EarlierState, fixes: Map<string, Map<string, GpsFix[]>>, keep: ReturnType<typeof keepAt>) {
    const heard = [...new Set([...fixes.values()].flatMap(buses => [...buses.values()].flatMap(list => list.map(f => f.at))))].sort((a, b) => a - b);
    for (const [id, row] of Object.entries(state.trips)) {
      const buses = fixes.get(id);
      if (!buses && !row.terminal) continue;
      const m = keep(id), line = m?.pattern.stopIds.map(s => stopById.get(s)), first = line?.[0], last = line?.at(-1);
      if (!m || !line || !hasCoordinates(first) || !hasCoordinates(last) || !pabt.has(last.id)) { delete row.terminal; continue; }
      const end = line.length - 1, startsAt = tripTimeAt(ds, m.trip, m.date, 0), endsAt = tripTimeAt(ds, m.trip, m.date, end), saved: Record<string, TerminalCarry> = {};
      for (const bus of new Set([...Object.keys(row.terminal ?? {}), ...buses?.keys() ?? []])) {
        const seen = (buses?.get(bus) ?? []).filter(f => onTripRun(f, startsAt, endsAt, last));
        const { pass: found, carry } = terminalArrival({ first, last }, seen, heard, row.terminal?.[bus]), pass = found && sooner(found, placeAgeOn(m.date));
        if (carry && (heard.at(-1) ?? 0) - carry[0] <= GPS_CONTINUITY_MS) saved[bus] = carry;
        if (!pass) continue;
        const est = row.est ??= {};
        est[end] = Math.min(est[end] ?? Infinity, pass.at);
        dropStopPredictions(row, end);
        if (!row.progress || end > row.progress[1]) row.progress = [pass.at, end];
      }
      if (Object.keys(saved).length) row.terminal = saved; else delete row.terminal;
    }
  }
  function answer(state: EarlierState, query: EarlierQuery, now: number): EarlierAnswer {
    const today = localYmd(now, ds.meta.timezone);
    const items: { scheduled: number; bus: EarlierBus }[] = [];
    for (const [id, row] of Object.entries(state.trips)) {
      const m = match(id); if (!m || m.route !== query.route || m.pattern.directionId !== query.direction) continue;
      // Any Port Authority stop ID is the rider's Port Authority (audit, Nov 24, 2026): late trips use other gates.
      const index = boardIndex(ds, m.pattern, query.stop);
      if (index < 0 || !row.progress) continue;
      // Gone only once the bus reaches a stop that is not the rider's place: a second Port Authority call
      // right after the first is still Port Authority (CodeRabbit #281). boardIndex guarantees one exists.
      let leave = index + 1;
      while (leave < m.pattern.stopIds.length && samePlace(ds, m.pattern.stopIds[leave]!, query.stop)) leave++;
      if (row.progress[1] < leave) continue;
      const scheduled = tripTimeAt(ds, m.trip, m.date, index);
      // Live progress already shows the bus left; a bus that left early is listed before its scheduled time,
      // and one that left just before midnight counts for today (Neon BONUS Nov24).
      if (localYmd(scheduled, ds.meta.timezone) !== today
        && (m.date > today || localYmd(row.progress[0], ds.meta.timezone) !== today)) continue;
      function time(i: number, arrival: boolean): EarlierTime {
        const scheduledAt = m!.trip.estimated?.includes(i) ? null : arrival ? tripArrivalAt(ds, m!.trip, m!.date, i) ?? null : tripTimeAt(ds, m!.trip, m!.date, i);
        const gps = row.gps[i], est = row.est?.[i], p = row.predictions[`${i}:${arrival ? 'arrival' : 'departure'}`];
        const evidence = gps !== undefined ? { at: gps, sourceAt: gps, kind: 'gps' as const }
          : est !== undefined ? { at: est, sourceAt: est, kind: 'gps-estimate' as const }
          : p ? { at: p.at, sourceAt: p.observedAt, kind: 'prediction' as const } : null;
        return { scheduledAt, evidence: evidence && { ...evidence, minutesLate: scheduledAt === null ? null : Math.round((evidence.at - scheduledAt) / 60_000) } };
      }
      // The last Port Authority call: live arrival evidence is kept only for the final terminal call, never the drop-off before it.
      let terminal = -1;
      for (let i = m.pattern.stopIds.length - 1; i > index; i--) if (pabt.has(m.pattern.stopIds[i]!) && !m.pattern.noDropOff?.includes(i)) { terminal = i; break; }
      items.push({ scheduled, bus: { route: m.route, direction: query.direction, stop: time(index, false), portAuthority: terminal >= 0 ? time(terminal, true) : null, order: scheduled } });
    }
    items.sort((a, b) => b.scheduled - a.scheduled);
    return { v: 1, query, generatedAt: now, coverageStart: state.coverageStart, through: state.through, gap: state.gap, items: items.slice(0, 5).map(i => i.bus) };
  }
  return { fold, answer, prune, stamp, carryOver };
}

/** Fail closed on a mismatched/malformed answer before rendering any time as history. */
export function parseEarlierAnswer(raw: unknown, query: EarlierQuery): EarlierAnswer | undefined {
  const a = raw as EarlierAnswer | null;
  const at = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
  const time = (t: EarlierTime) => !!t && (t.scheduledAt === null || at(t.scheduledAt)) && (t.evidence === null
    || (!!t.evidence && ['gps', 'gps-estimate', 'prediction'].includes(t.evidence.kind) && at(t.evidence.at) && at(t.evidence.sourceAt)
      && t.evidence.sourceAt <= a!.generatedAt && (t.evidence.kind === 'prediction' || t.evidence.at === t.evidence.sourceAt)
      && t.evidence.minutesLate === (t.scheduledAt === null ? null : Math.round((t.evidence.at - t.scheduledAt) / 60_000))));
  if (!a || a.v !== 1 || !a.query || a.query.route !== query.route || a.query.stop !== query.stop || a.query.direction !== query.direction
    || !at(a.generatedAt) || !at(a.coverageStart) || !at(a.through) || a.coverageStart > a.through || a.through > a.generatedAt
    || typeof a.gap !== 'boolean' || !Array.isArray(a.items) || a.items.length > 5
    || !a.items.every(i => i && i.route === query.route && i.direction === query.direction && (i.order === undefined || at(i.order)) && time(i.stop) && (i.portAuthority === null || time(i.portAuthority)))) return;
  return a;
}

/** The longest an Eastern day runs: 25 hours, when the clocks go back. */
const LONGEST_DAY_MS = 25 * 3600_000;
/** A public Earlier row has no identity. Only one exact scheduled instant can supply a trip lock. */
export function earlierBusTrip(ds: Dataset, row: EarlierBus, stopId: string, now: number): Departure | undefined {
  const at = row.stop.scheduledAt;
  if (at === null || !Number.isSafeInteger(at) || at <= 0 || Math.abs(now - at) > LONGEST_DAY_MS) return;
  const routeIds = ds.routes.filter(r => r.shortName === row.route).map(r => r.id);
  if (!routeIds.length) return;
  // The trips of the moment it was due, not of now: after midnight a late bus due to end before midnight is still on the road.
  const matches = lockableTrips(ds, { stopId, routeIds, directionId: row.direction }, at)
    .filter((d): d is Departure => d.stopIndex !== null && !d.estimated && d.departs === at);
  return matches.length === 1 ? matches[0] : undefined;
}
