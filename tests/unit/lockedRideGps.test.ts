import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { backupDeadlines } from '../../src/domain/backupDeadlines';
import { createBusSession, MAX_POSITION_HISTORY, reduceBusSession, type BusSession, type PositionRecord } from '../../src/domain/busLock';
import { gpsDestinationArrival, observedDestinationArrival, validDestinationArrival } from '../../src/domain/destinationArrival';
import { LIVE_MAX_AGE_MS } from '../../src/domain/liveBus';
import { lockedRideGpsPass } from '../../src/domain/lockedRideGps';
import { loadLock, saveLock } from '../../src/domain/lockStore';
import { departuresOn } from '../../src/domain/schedule';
import { tripUpdate } from '../../src/domain/tripUpdate';
import type { Dataset } from '../../src/domain/types';
import { ArrivalResult } from '../../src/ui/DestinationArrival';
import { FollowStops } from '../../src/ui/FollowBus';
import { BackupDeadlines } from '../../src/ui/BackupDeadlines';
import { strings } from '../../src/ui/i18n';

const NOW = Date.parse('2026-11-04T05:18:00Z');
const MIN = 60_000;
const lon = (index: number) => -74 + index * 0.004;
const ds: Dataset = {
  meta: { demo: false, source: 'Synthetic', feedVersion: 'gps-fixture', builtAt: '2026-11-01', timezone: 'America/New_York' },
  routes: [{ id: 'R', shortName: '165', longName: 'Synthetic route' }],
  stops: ['A', 'B', 'C', 'D', 'E'].map((id, i) => ({ id, name: id, lat: 40.9, lon: lon(i) })),
  patterns: [{ id: 'P', routeId: 'R', directionId: 0, headsign: 'E', stopIds: ['A', 'B', 'C', 'D', 'E'] }],
  trips: [{ id: 'overnight', patternId: 'P', serviceId: 'daily', times: [86400, 86700, 87300, 87900, 88500] }],
  calendars: { daily: { start: '20261101', end: '20261130', days: [true, true, true, true, true, true, true], added: [], removed: [] } },
};
const leg = { fromStopId: 'B', toStopId: 'E', routeIds: ['R'] };
function waiting(dataset = ds, stopId = 'B') {
  const dep = departuresOn(dataset, { stopId, date: '20261104' })[0]!;
  return reduceBusSession(createBusSession(dep, NOW - MIN, undefined, dataset), { type: 'start_waiting', now: NOW - MIN });
}
function fix(s: BusSession, index: number, at: number, patch?: Partial<PositionRecord>): PositionRecord {
  return {
    vehicleId: 'bus-A', tripInstanceId: s.departure.tripInstanceId, source: 'official',
    observedAt: at, receivedAt: at, lat: 40.9, lon: lon(index), ...patch,
  };
}
function observe(s: BusSession, index: number, at: number, patch?: Partial<PositionRecord>) {
  const p = fix(s, index, at, patch);
  return reduceBusSession(s, { type: 'observation', obs: p, receivedAt: p.receivedAt, source: p.source });
}
function learn(s: BusSession, dataset = ds) {
  const value = lockedRideGpsPass(dataset, s);
  return value ? reduceBusSession(s, { type: 'gps_pass', value }) : s;
}
function bracket(s: BusSession, end = 2.5) {
  return observe(observe(s, 1.5, NOW), end, NOW + MIN);
}
function checked(s: BusSession, now = NOW + MIN) {
  return reduceBusSession(s, { type: 'feed_status', state: 'ok', tripInstanceId: s.departure.tripInstanceId, now });
}
function skip(s: BusSession, index: number) {
  return reduceBusSession(s, { type: 'official_skips', tripInstanceId: s.departure.tripInstanceId,
    indices: [index], observedAt: NOW, now: NOW + MIN });
}

describe('GPS passes on an exact locked ride', () => {
  it('marks passed when official fixes bracket the stop beyond the rider, with the proof time', () => {
    const s = learn(bracket(waiting()));
    expect(s.phase).toBe('passed');
    expect(s.gpsPass).toMatchObject({ reached: 2, at: NOW + MIN / 2, observedAt: NOW + MIN, vehicleId: 'bus-A' });
    expect(s.lock.vehicleId).toBe('bus-A');
    expect(s.stopCalls ?? []).toEqual([]);
    expect(s.reports).toEqual([]);
    expect(lockedRideGpsPass(ds, s)).toBeUndefined();
  });

  it('keeps waiting when GPS counts only the rider’s own stop', () => {
    const s = learn(observe(observe(waiting(), 0.5, NOW), 1.5, NOW + MIN));
    expect(s.gpsPass?.reached).toBe(1);
    expect(s.phase).toBe('waiting');
  });

  it('does not call the bus passed from one lone fix at a stop beyond the rider (review, Dec 23, 2026)', () => {
    // A bus first seen at stop D may be on the trip before this one, labeled early: one fix shows no direction.
    const lone = learn(observe(waiting(), 3, NOW));
    expect(lone.phase).toBe('waiting');
    expect(lone.gpsPass).toMatchObject({ reached: -1, at: 0, observedAt: 0, carry: [NOW, expect.closeTo(3), 3] });
    // Still there a minute later: no new stop, so still no proof.
    const still = learn(observe(lone, 3, NOW + MIN));
    expect(still.phase).toBe('waiting');
    // Moving on to the last stop is a pass with an earlier fix behind it.
    const moved = learn(observe(still, 4, NOW + 2 * MIN));
    expect(moved.phase).toBe('passed');
    expect(moved.gpsPass).toMatchObject({ reached: 4, at: NOW + 2 * MIN, observedAt: NOW + 2 * MIN });
    // A saved session with the detector's count ahead of the proven one still resumes.
    const map = new Map<string, string>();
    const store = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k) };
    saveLock(store, ds, { leg, dep: { ...lone.departure, stopIndex: lone.departure.stopIndex! }, session: lone }, NOW + MIN);
    expect(loadLock(store, ds, NOW + MIN)?.session.gpsPass).toEqual(lone.gpsPass);
  });

  it('ignores fixes from before the trip leaves its first stop (review, Dec 23, 2026)', () => {
    // This trip leaves stop A five minutes from now; the same bus label can still be finishing the trip before it.
    const later: Dataset = { ...ds, trips: [{ ...ds.trips[0]!, times: ds.trips[0]!.times.map(t => t + 23 * 60) }] };
    const early = learn(observe(observe(waiting(later), 1.5, NOW), 2.5, NOW + MIN), later);
    expect(early.phase).toBe('waiting');
    expect(early.gpsPass).toBeUndefined();
    // From three minutes before the start on, fixes count again.
    const counted = learn(observe(observe(early, 2.6, NOW + 2 * MIN), 3.5, NOW + 3 * MIN), later);
    expect(counted.phase).toBe('passed');
    expect(counted.gpsPass).toMatchObject({ reached: 3, observedAt: NOW + 3 * MIN });
  });

  it('does not call the bus passed while it still waits at the last stop for this trip (Dec 26, 2026)', () => {
    // The trip left stop A eight minutes ago on paper; its bus has not left the far end yet.
    const later: Dataset = { ...ds, trips: [{ ...ds.trips[0]!, times: ds.trips[0]!.times.map(t => t + 10 * 60) }] };
    const parked = learn(observe(observe(waiting(later), 4, NOW), 4, NOW + MIN), later);
    expect(parked.phase).toBe('waiting');
    expect(parked.gpsPass).toBeUndefined();
  });

  it('dates the pass from its proving fix when a later fix arrives in the same batch', () => {
    const s = learn(observe(bracket(waiting()), 2.5, NOW + MIN + 5_000));
    expect(s.gpsPass).toMatchObject({ reached: 2, at: NOW + MIN / 2, observedAt: NOW + MIN,
      carry: [NOW + MIN + 5_000, expect.closeTo(2.5), 2] });
  });

  it.each([
    { vehicleId: 'bus-B' },
    { tripInstanceId: 'overnight@20261104' },
    { source: 'demo' as const },
  ])('never uses another vehicle, trip instance or demo fix (%j)', patch => {
    const s = observe(waiting(), 1.5, NOW);
    const other = fix(s, 2.5, NOW + MIN, patch);
    // Also exercise the history filter directly, as a saved history may contain prior identities.
    const learned = learn({ ...s, history: [...s.history, other] });
    expect(learned.phase).toBe('waiting');
    expect(learned.gpsPass?.reached).toBe(-1);
    const pending = reduceBusSession(s, { type: 'observation', obs: other, source: other.source, receivedAt: other.receivedAt });
    expect(learn(pending).phase).toBe('waiting');
    expect(pending.lock.vehicleId).toBe('bus-A');
  });

  it('leaves the demo’s behavior alone even with matching coordinates', () => {
    const s = bracket(waiting());
    expect(learn(s, { ...ds, meta: { ...ds.meta, demo: true } })).toBe(s);
  });

  it('keeps waiting at a back-to-back call at the same New York station', () => {
    const terminal = structuredClone(ds);
    terminal.stops[1]!.terminal = terminal.stops[2]!.terminal = 'PABT';
    const s = learn(bracket(waiting(terminal)), terminal);
    expect(s.terminalIndices).toEqual([1, 2]);
    expect(s.gpsPass?.reached).toBe(2);
    expect(s.phase).toBe('waiting');
  });

  it.each(['arrived', 'boarded'] as const)('keeps the rider’s %s phase after a pass', type => {
    const s = reduceBusSession(waiting(), { type, now: NOW });
    expect(learn(bracket(s)).phase).toBe(s.phase);
  });

  it.each(['needs_confirmation', 'cancelled', 'ended'] as const)('leaves a %s lock unchanged', status => {
    const s = bracket(waiting());
    const blocked = { ...s, lock: { ...s.lock, status } };
    expect(lockedRideGpsPass(ds, blocked)).toBeUndefined();
    const value = lockedRideGpsPass(ds, s)!;
    expect(reduceBusSession(blocked, { type: 'gps_pass', value })).toBe(blocked);
  });

  it('does not use a skipped stop as passed-beyond evidence or an arrival', () => {
    const s = learn(checked(skip(bracket(waiting()), 2)));
    expect(s.phase).toBe('waiting');
    expect(gpsDestinationArrival(ds, s, 2, NOW + MIN)).toBeUndefined();
    expect(skip(learn(bracket(waiting())), 2).phase).toBe('waiting');
  });

  it('keeps a passed bus passed when the same fixes also bracket a skipped stop (CodeRabbit, #522)', () => {
    // C and D are both bracketed; NJ Transit says the trip skips D. The pass at C still counts.
    const s = learn(checked(skip(bracket(waiting(), 3.5), 3)));
    expect(s.gpsPass?.reached).toBe(2);
    expect(s.phase).toBe('passed');
  });

  it('keeps the furthest proven stop when over 120 fixes have trimmed away its evidence', () => {
    let s = learn(bracket(waiting()));
    for (let i = 1; i <= MAX_POSITION_HISTORY + 1; i++) s = learn(observe(s, 2.5, NOW + MIN + i * 1000));
    expect(s.history).toHaveLength(MAX_POSITION_HISTORY);
    expect(s.history[0]!.observedAt).toBeGreaterThan(NOW + MIN);
    expect(s.gpsPass).toMatchObject({ reached: 2, at: NOW + MIN / 2, observedAt: NOW + MIN });
    expect(s.phase).toBe('passed');
  });

  it('restarts carry only after the rider accepts a replacement vehicle', () => {
    const original = learn(bracket(waiting()));
    const pendingAt = NOW + 2 * MIN;
    const pending = observe(original, 0.5, pendingAt, { vehicleId: 'bus-B' });
    expect(learn(pending)).toBe(pending);
    expect(pending.lock.status).toBe('needs_confirmation');
    expect(pending.gpsPass).toBe(original.gpsPass);
    const swapped = learn(reduceBusSession(pending, { type: 'confirm_pending', now: pendingAt }));
    expect(swapped.lock.vehicleId).toBe('bus-B');
    expect(swapped.phase).toBe('waiting');
    expect(swapped.gpsPass).toMatchObject({ reached: -1, vehicleId: 'bus-B' });
  });

  it('rejects mismatched trip or vehicle, out-of-range, fractional or future pass evidence', () => {
    const s = bracket(waiting()), value = lockedRideGpsPass(ds, s)!;
    for (const bad of [
      { tripInstanceId: 'overnight@20261104' }, { vehicleId: 'bus-B' }, { reached: 5 }, { reached: 1.5 },
      { observedAt: NOW + MIN + 1 }, { at: NOW + MIN + 1 }, { carry: [NOW + MIN, 5, 2] },
    ]) expect(reduceBusSession(s, { type: 'gps_pass', value: { ...value, ...bad } as typeof value })).toBe(s);
  });
});

describe('GPS destination arrival', () => {
  it('uses the interpolated middle-stop time and requires a bus identity', () => {
    const s = learn(checked(bracket(waiting())));
    const arrival = gpsDestinationArrival(ds, s, 2, NOW + MIN);
    expect(arrival).toMatchObject({ source: 'gps_estimate', at: NOW + MIN / 2, stopId: 'C', vehicleId: 'bus-A' });
    expect(validDestinationArrival({ ...arrival, vehicleId: undefined })).toBe(false);
    expect(reduceBusSession(s, { type: 'destination_arrival', arrival: arrival!, now: NOW + MIN }).destinationArrival).toEqual(arrival);
  });

  it('needs a fix at the final stop, even if GPS already reached the preceding stop', () => {
    const nearEnd = learn(checked(observe(observe(waiting(), 2.5, NOW), 3.7, NOW + MIN)));
    expect(nearEnd.gpsPass?.reached).toBe(3);
    expect(gpsDestinationArrival(ds, nearEnd, 4, NOW + MIN)).toBeUndefined();
    const finalAt = NOW + 2 * MIN;
    const atEnd = learn(checked(observe(nearEnd, 4, finalAt), finalAt));
    expect(gpsDestinationArrival(ds, atEnd, 4, finalAt)).toMatchObject({ source: 'gps_estimate', at: finalAt, stopId: 'E' });
  });

  it('gives a drop-off its own time, never a later stop’s, when one pair of fixes brackets two stops (CodeRabbit, #522)', () => {
    // Fixes at 1.5 and 3.5, one minute apart: C is passed 15 seconds in, D 45 seconds in.
    const wide = checked(bracket(waiting(), 3.5));
    const forC = lockedRideGpsPass(ds, wide, 2)!;
    expect(forC).toMatchObject({ reached: 2, at: NOW + MIN / 4, observedAt: NOW + MIN });
    const s = reduceBusSession(wide, { type: 'gps_pass', value: forC });
    expect(gpsDestinationArrival(ds, s, 2, NOW + MIN)).toMatchObject({ source: 'gps_estimate', stopId: 'C', at: NOW + MIN / 4 });
    // Without the drop-off the furthest stop is recorded, and its time is never given to the stop before it.
    const furthest = learn(wide);
    expect(furthest.gpsPass).toMatchObject({ reached: 3, at: NOW + 3 * MIN / 4 });
    expect(gpsDestinationArrival(ds, furthest, 2, NOW + MIN)).toBeUndefined();
    expect(gpsDestinationArrival(ds, furthest, 3, NOW + MIN)).toMatchObject({ stopId: 'D', at: NOW + 3 * MIN / 4 });
    // Once a later stop is recorded, the drop-off's arrival is unknown again rather than borrowed.
    const on = learn(checked(observe(s, 4, NOW + 2 * MIN), NOW + 2 * MIN));
    expect(on.gpsPass?.reached).toBe(4);
    expect(gpsDestinationArrival(ds, on, 2, NOW + 2 * MIN)).toBeUndefined();
  });

  it('does not count a GPS pass at a staging stop inside a New York terminal, only at the final stop (CodeRabbit, #522)', () => {
    const terminal: Dataset = { ...ds, stops: ds.stops.map(stop => ['D', 'E'].includes(stop.id) ? { ...stop, terminal: 'PABT' } : stop) };
    const s = learn(checked(observe(observe(waiting(terminal), 2.5, NOW), 3.5, NOW + MIN)), terminal);
    expect(s.gpsPass?.reached).toBe(3);
    expect(gpsDestinationArrival(terminal, s, 3, NOW + MIN)).toBeUndefined();
    expect(gpsDestinationArrival(ds, s, 3, NOW + MIN)).toMatchObject({ source: 'gps_estimate', stopId: 'D' });
    const finalAt = NOW + 2 * MIN;
    const atEnd = learn(checked(observe(s, 4, finalAt), finalAt), terminal);
    expect(gpsDestinationArrival(terminal, atEnd, 4, finalAt)).toMatchObject({ source: 'gps_estimate', stopId: 'E', at: finalAt });
  });

  it('does not record a GPS arrival from a stale fix, a stale feed check, demo, or stop-less following', () => {
    const s = learn(checked(bracket(waiting())));
    const late = NOW + MIN + LIVE_MAX_AGE_MS + 1;
    expect(gpsDestinationArrival(ds, checked(s, late), 2, late)).toBeUndefined();
    expect(gpsDestinationArrival(ds, { ...s, officialFeed: { state: 'ok', checkedAt: NOW - LIVE_MAX_AGE_MS } }, 2, NOW + MIN)).toBeUndefined();
    expect(gpsDestinationArrival({ ...ds, meta: { ...ds.meta, demo: true } }, s, 2, NOW + MIN)).toBeUndefined();
    expect(gpsDestinationArrival(ds, { ...s, phase: 'following' }, 2, NOW + MIN)).toBeUndefined();
  });

  it('prefers a fresh official stopped-at arrival when GPS also finds that stop', () => {
    const at = NOW + MIN;
    const s = learn(checked(observe(observe(waiting(), 1.5, NOW), 2, at,
      { stopCall: { status: 'stopped_at', stopId: 'C', stopIndex: 2 } })));
    expect(gpsDestinationArrival(ds, s, 2, at)?.source).toBe('gps_estimate');
    const arrival = observedDestinationArrival(ds, s, 2, at) ?? gpsDestinationArrival(ds, s, 2, at);
    expect(arrival?.source).toBe('njt_stopped_at');
  });
});

describe('GPS pass storage and rider-facing evidence', () => {
  it('round-trips valid pass evidence and drops only the malformed GPS portion', () => {
    let stored: string | null = null;
    const store = { getItem: () => stored, setItem: (_key: string, value: string) => { stored = value; }, removeItem: () => { stored = null; } };
    const s = learn(bracket(waiting())), now = NOW + MIN;
    const dep = waiting().departure;
    if (dep.stopIndex === null) throw new Error('Fixture has no boarding stop');
    const saved = { dep: { ...dep, stopIndex: dep.stopIndex }, leg, session: s };
    saveLock(store, ds, saved, now);
    expect(loadLock(store, ds, now)?.session.gpsPass).toEqual(s.gpsPass);
    for (const bad of [null, { ...s.gpsPass, vehicleId: 'bus-B' }, { ...s.gpsPass, carry: [NOW, 2, 2, NOW, 2] },
      { ...s.gpsPass, observedAt: now + 1 }, { ...s.gpsPass, reached: 99 }, { ...s.gpsPass, lat: 40.9 }]) {
      const value = JSON.parse(store.getItem()!);
      value.session.gpsPass = bad;
      store.setItem('', JSON.stringify(value));
      const resumed = loadLock(store, ds, now)?.session;
      expect(resumed?.id).toBe(s.id);
      expect(resumed?.gpsPass).toBeUndefined();
      expect(resumed?.phase).toBe('waiting');
    }
  });

  it('gives backups the GPS reason, with official and rider reports taking precedence', () => {
    const now = NOW + MIN;
    const s = learn(bracket(waiting()));
    expect(backupDeadlines(ds, s, 4, now, 10)).toMatchObject({ show: true, reason: 'passed_gps' });
    const official = observe(s, 3, now + MIN, { stopCall: { status: 'stopped_at', stopId: 'D', stopIndex: 3 } });
    expect(backupDeadlines(ds, official, 4, now + MIN, 10)).toMatchObject({ show: true, reason: 'passed_official' });
    const reported = reduceBusSession(waiting(), { type: 'passed_without_stopping', now: NOW });
    expect(backupDeadlines(ds, learn(bracket(reported)), 4, now, 10)).toMatchObject({ show: true, reason: 'passed' });
    expect(tripUpdate(ds, s, 4, now).update.kind).toBe('planning');
  });

  it.each(['en', 'es'] as const)('renders GPS estimates with their source and age in %s', lang => {
    const now = NOW + MIN + 5_000, t = strings[lang];
    const s = learn(checked(bracket(waiting())));
    const dep = waiting().departure;
    if (dep.stopIndex === null) throw new Error('Fixture has no boarding stop');
    const follow = renderToStaticMarkup(createElement(FollowStops, {
      ds, dep: { ...dep, stopIndex: dep.stopIndex }, session: s, lang, now, live: undefined, onChooseStop: () => {}, onDrive: () => {},
    }));
    const backups = renderToStaticMarkup(createElement(BackupDeadlines, {
      ds, session: s, alightIndex: 4, now, t, lang, gateText: () => undefined, badge: () => null, onOpen: () => {},
    }));
    const value = gpsDestinationArrival(ds, s, 2, now)!;
    const arrival = renderToStaticMarkup(createElement(ArrivalResult, { value, ds, t, lang, tz: ds.meta.timezone }));
    expect(follow).toContain(lang === 'en' ? 'Dale!’s estimate from NJ Transit GPS · 5 sec ago' : 'Estimación de Dale! con datos del GPS de NJ Transit · hace 5 s');
    expect(backups).toContain(lang === 'en' ? 'your bus past your stop' : 'tu autobús ya pasó tu parada');
    expect(follow + backups).not.toMatch(/without stopping|sin parar|already stopped|ya paró/);
    expect(arrival).toContain('<dd>~');
    expect(arrival).toContain(lang === 'en' ? 'Estimated arrival' : 'Llegada estimada');
    expect(arrival).toContain(lang === 'en' ? 'Dale!’s estimate from NJ Transit GPS' : 'Estimación de Dale! con datos del GPS de NJ Transit');
  });
});
