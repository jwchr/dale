import { describe, expect, it } from 'vitest';
import { createBusSession, MAX_POSITION_HISTORY, reduceBusSession, terminalIndicesFor, type BusSession } from '../../src/domain/busLock';
import { lockableTrips } from '../../src/domain/schedule';
import { earlierBusTrip } from '../../src/domain/earlierBuses';
import { offerAlternatives } from '../../src/domain/alternatives';
import { wantedRide } from '../../src/domain/lockedAlerts';
import { toPastReports } from '../../src/domain/reportHistory';
import { backupDeadlines } from '../../src/domain/backupDeadlines';
import { saveLock, loadLock } from '../../src/domain/lockStore';
import { tripUpdate } from '../../src/domain/tripUpdate';
import type { Dataset, Departure } from '../../src/domain/types';

// Synthetic schedule and positions only. Acceptance evidence: pinned exact UTC instants below.
// Risks: false boarding claims (high), silent stop/trip changes (high), ambiguous dates (high).
// Mitigation: explicit phase gates, exact trip/date and stop sequence, unique epoch-ms matching.
const NOW = Date.parse('2026-11-04T05:05:00Z'); // 12:05 AM Eastern
function dataset(): Dataset {
  return {
    meta: { demo: false, source: 'Synthetic', feedVersion: 'test', builtAt: '2026-11-01', timezone: 'America/New_York' },
    routes: [{ id: 'R', shortName: '165', longName: 'Synthetic route' }],
    stops: ['A', 'B', 'C', 'D'].map(id => ({ id, name: id })),
    patterns: [{ id: 'P', routeId: 'R', directionId: 0, headsign: 'D', stopIds: ['A', 'B', 'C', 'D'] }],
    trips: [{ id: 'overnight', patternId: 'P', serviceId: 'daily', times: [86400, 86700, 87300, 87900] }],
    calendars: { daily: { start: '20261101', end: '20261130', days: [true, true, true, true, true, true, true], added: [], removed: [] } },
  };
}
function departure(ds = dataset()): Departure {
  return lockableTrips(ds, { stopId: 'B' }, NOW).find(d => d.serviceDate === '20261103')! as Departure;
}
function observe(s: BusSession, index: number, at = NOW, source: 'official' | 'demo' = 'official', id = s.departure.tripInstanceId): BusSession {
  return reduceBusSession(s, { type: 'observation', source, receivedAt: at, obs: {
    tripInstanceId: id, vehicleId: 'synthetic-vehicle', observedAt: at, lat: 40, lon: -74,
    stopCall: { status: 'stopped_at', stopIndex: index, stopId: s.departure.pattern.stopIds[index] ?? 'invalid' },
  } });
}

describe('anywhere and passed locks', () => {
  it('does not offer other ways at a newly chosen later stop after an earlier pass-up', () => {
    const dep = departure();
    let session = createBusSession(dep, NOW);
    session = reduceBusSession(session, { type: 'start_waiting', now: NOW });
    session = reduceBusSession(session, { type: 'passed_without_stopping', now: NOW });
    expect(offerAlternatives(session, NOW)).toBe(true);
    const later = { ...dep, stopIndex: 2, departs: NOW + 12 * 60_000 };
    session = reduceBusSession(session, { type: 'choose_stop', departure: later, now: NOW });
    expect(session.phase).toBe('waiting');
    expect(session.reports).toEqual([expect.objectContaining({ stopIndex: dep.stopIndex, kind: 'passed_without_stopping' })]);
    expect(offerAlternatives(session, NOW)).toBe(false);
  });
  it('still knows the bus passed a stop after the GPS history fills up (Greptile, #348)', () => {
    const ds = dataset(), dep = departure(ds);
    let s = observe(createBusSession({ ...dep, stopIndex: null }, NOW), 2, NOW + 1000);
    for (let i = 2; i < MAX_POSITION_HISTORY + 20; i++)
      s = reduceBusSession(s, { type: 'observation', source: 'official', receivedAt: NOW + i * 1000, obs: {
        tripInstanceId: dep.tripInstanceId, vehicleId: 'synthetic-vehicle', observedAt: NOW + i * 1000, lat: 40, lon: -74 } });
    expect(s.history.some(p => p.stopCall)).toBe(false);
    expect(s.stopCalls?.map(p => p.stopCall!.stopIndex)).toEqual([2]);
    s = reduceBusSession(s, { type: 'choose_stop', departure: dep, now: NOW + 200_000 });
    expect(s.phase).toBe('passed');
  });
  it('follows with no boarding stop through the final stop, without boarding claims or alerts', () => {
    const ds = dataset(), dep = { ...departure(ds), stopIndex: null };
    let s = createBusSession(dep, NOW);
    expect(s.phase).toBe('following');
    for (let i = 0; i < 4; i++) {
      const now = NOW + i * 60_000;
      s = observe(s, i, now);
      s = reduceBusSession(s, { type: 'tick', now });
      for (const type of ['start_waiting', 'arrived', 'boarded', 'left', 'no_bus', 'passed_without_stopping'] as const)
        s = reduceBusSession(s, { type, now });
      expect(s.phase).toBe('following');
      expect(s.departure.stopIndex).toBeNull();
      expect(s.lock.tripInstanceId).toBe('overnight@20261103');
      expect(s.lock.status).toBe('tracked');
      expect(s.reports).toEqual([]);
      expect(wantedRide(s, 3, 'en')).toBeUndefined();
      expect(tripUpdate(ds, s, 3, now).update.kind).toBe('planning');
    }
    expect(s.history).toHaveLength(4);
    expect(observe(s, 3, NOW + 5 * 60_000, 'official', 'overnight@20261104').lock.tripInstanceId).toBe(dep.tripInstanceId);
  });

  it('marks a bus already beyond the selected stop as passed, preserving that stop and comparisons', () => {
    const dep = departure();
    const s = observe(createBusSession(dep, NOW), 2);
    expect(s.phase).toBe('passed');
    expect(s.departure).toEqual(dep);
    expect(offerAlternatives(s, NOW)).toBe(true);
    expect(wantedRide(s, 3, 'en')).toBeUndefined();
    expect(reduceBusSession(s, { type: 'tick', now: NOW + 60_000 }).phase).toBe('passed');
    expect(reduceBusSession(s, { type: 'start_waiting', now: NOW }).phase).toBe('passed');
    expect(reduceBusSession(s, { type: 'arrived', now: NOW }).reports).toEqual([]);
    expect(reduceBusSession(s, { type: 'boarded', now: NOW }).phase).toBe('onboard'); // a late "I boarded" tap still counts
    expect(tripUpdate(dataset(), s, 3, NOW).update.kind).toBe('planning');
    // Like an unboarded viewing lock, a passed lock still records the bus's official arrival at the drop-off (bus evidence, not a boarding claim).
    const atD = observe(s, 3, NOW + 60_000);
    expect(atD.phase).toBe('passed');
    const arrival = { tripInstanceId: dep.tripInstanceId, stopId: 'D', stopIndex: 3, destination: 'D', route: '165',
      source: 'njt_stopped_at' as const, at: NOW + 60_000, recordedAt: NOW + 60_000, vehicleId: 'synthetic-vehicle' };
    expect(reduceBusSession(atD, { type: 'destination_arrival', arrival, now: NOW + 60_000 }).destinationArrival).toEqual(arrival);
    // Selecting a stop supplies its scheduled departure, so its clock is never borrowed from B.
    const later = lockableTrips(dataset(), { stopId: 'C' }, NOW).find(d => d.tripInstanceId === dep.tripInstanceId)! as Departure;
    const waiting = reduceBusSession(s, { type: 'choose_stop', departure: later, now: NOW });
    expect(waiting.phase).toBe('waiting');
    expect(waiting.departure.stopIndex).toBe(2);
    expect(waiting.departure.departs).toBe(Date.parse('2026-11-04T05:15:00Z'));
    expect(waiting.lock).toEqual(s.lock);
    expect(s.departure.stopIndex).toBe(1);
    const following = reduceBusSession(s, { type: 'follow', now: NOW });
    expect(following.phase).toBe('following');
    expect(following.departure.stopIndex).toBeNull();
    expect(following.lock).toEqual(s.lock);
  });

  it('keeps passed evidence when a newer position has no stop call and a later stop is chosen (Codex, #332)', () => {
    const dep = departure();
    const atD = observe(createBusSession(dep, NOW), 3);
    expect(atD.phase).toBe('passed');
    const moved = reduceBusSession(atD, { type: 'observation', source: 'official', receivedAt: NOW + 30_000, obs: {
      tripInstanceId: dep.tripInstanceId, vehicleId: 'synthetic-vehicle', observedAt: NOW + 30_000, lat: 40.01, lon: -74 } });
    expect(moved.lock.last?.stopCall).toBeUndefined();
    const later = lockableTrips(dataset(), { stopId: 'C' }, NOW).find(d => d.tripInstanceId === dep.tripInstanceId)! as Departure;
    expect(reduceBusSession(moved, { type: 'choose_stop', departure: later, now: NOW + 30_000 }).phase).toBe('passed');
    // A demo report beyond the stop never counts.
    const demo = observe(createBusSession(dep, NOW), 3, NOW, 'demo');
    expect(demo.phase).toBe('viewing');
  });

  it('rechecks passed after the rider keeps the original bus over a replacement (Codex, #332)', () => {
    const dep = departure();
    let s = observe(reduceBusSession(createBusSession(dep, NOW), { type: 'start_waiting', now: NOW }), 0);
    s = reduceBusSession(s, { type: 'observation', source: 'official', receivedAt: NOW + 30_000, obs: {
      tripInstanceId: dep.tripInstanceId, vehicleId: 'synthetic-replacement', observedAt: NOW + 30_000, lat: 40, lon: -74 } });
    expect(s.lock.status).toBe('needs_confirmation');
    s = observe(s, 2, NOW + 60_000);
    expect(s.phase).toBe('waiting'); // held while the rider decides
    const kept = reduceBusSession(s, { type: 'reject_pending', now: NOW + 90_000 });
    expect(kept.lock.status).not.toBe('needs_confirmation');
    expect(kept.phase).toBe('passed');
  });

  it('keeps a rider who said the bus arrived in that state, so "I boarded" stays available (Codex, #332)', () => {
    let s = reduceBusSession(createBusSession(departure(), NOW), { type: 'start_waiting', now: NOW });
    s = reduceBusSession(s, { type: 'arrived', now: NOW + 1_000 });
    expect(s.phase).toBe('arrived');
    expect(observe(s, 2).phase).toBe('arrived');
    expect(reduceBusSession(observe(s, 2), { type: 'boarded', now: NOW + 70_000 }).phase).toBe('onboard');
  });

  it('changes waiting to passed only on accepted official, exact-trip, valid downstream stop evidence', () => {
    const waiting = reduceBusSession(createBusSession(departure(), NOW), { type: 'start_waiting', now: NOW });
    expect(observe(waiting, 0).phase).toBe('waiting'); // still coming
    expect(observe(waiting, 1).phase).toBe('waiting');
    expect(observe(waiting, 2, NOW, 'demo').phase).toBe('waiting');
    expect(observe(waiting, 99).phase).toBe('waiting');
    expect(observe(waiting, 2, NOW, 'official', 'overnight@20261104').phase).toBe('waiting');
    expect(observe(waiting, 2).phase).toBe('passed');
    const late = reduceBusSession(observe(waiting, 2), { type: 'boarded', now: NOW });
    expect(late.phase).toBe('onboard');
    expect(late.departure.stopIndex).toBe(1);
    const onboard = reduceBusSession(waiting, { type: 'boarded', now: NOW });
    expect(observe(onboard, 2).phase).toBe('onboard');
  });

  it('keeps passed comparisons and its saved boarding lock, and leaves reports at their original stops', () => {
    const ds = dataset(), dep = departure(ds);
    let waiting = reduceBusSession(createBusSession(dep, NOW), { type: 'start_waiting', now: NOW });
    waiting = reduceBusSession(waiting, { type: 'passed_without_stopping', now: NOW });
    const passed = observe(waiting, 2);
    expect(backupDeadlines(ds, passed, 3, NOW, 10)).toMatchObject({ show: true, reason: 'passed' });
    const values = new Map<string, string>();
    const store = { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => { values.set(k, v); }, removeItem: (k: string) => { values.delete(k); } };
    saveLock(store, ds, { dep, leg: { fromStopId: 'B', toStopId: 'D', routeIds: ['R'] }, session: passed }, NOW);
    expect(loadLock(store, ds, NOW)?.session.phase).toBe('passed');
    const later = lockableTrips(ds, { stopId: 'C' }, NOW).find(d => d.tripInstanceId === dep.tripInstanceId)! as Departure;
    const changed = reduceBusSession(passed, { type: 'choose_stop', departure: later, now: NOW });
    expect(toPastReports(ds, changed)).toMatchObject([{ stopId: 'B', slot: 1445, atMin: 0 }]);
    expect(toPastReports(ds, reduceBusSession(changed, { type: 'follow', now: NOW }))).toEqual(toPastReports(ds, changed));
  });

  it('rejects a different trip/date, earlier stop, terminal or no-pickup stop selection', () => {
    const dep = departure(), s = observe(createBusSession(dep, NOW), 2);
    for (const candidate of [dep, { ...dep, stopIndex: 0 }, { ...dep, stopIndex: 3 },
      { ...dep, stopIndex: 2, tripInstanceId: 'overnight@20261104', serviceDate: '20261104' },
      { ...dep, stopIndex: 2, pattern: { ...dep.pattern, noPickup: [2] } }])
      expect(reduceBusSession(s, { type: 'choose_stop', departure: candidate, now: NOW })).toBe(s);
  });
});

describe('passed checks at back-to-back stops (Codex and Greptile review of #332)', () => {
  // Synthetic: two Port Authority platforms in a row (T1, T2), then C and D.
  function terminalDataset(): Dataset {
    const ds = dataset();
    return { ...ds,
      stops: [{ id: 'T1', name: 'T1', terminal: 'PABT' }, { id: 'T2', name: 'T2', terminal: 'PABT' }, { id: 'C', name: 'C' }, { id: 'D', name: 'D' }],
      patterns: [{ id: 'P', routeId: 'R', directionId: 0, headsign: 'D', stopIds: ['T1', 'T2', 'C', 'D'] }] };
  }
  function terminalDeparture(ds: Dataset): Departure {
    return lockableTrips(ds, { stopId: 'T1' }, NOW).find(d => d.serviceDate === '20261103')! as Departure;
  }

  it('a stop at the next Port Authority platform does not mean the bus left', () => {
    const ds = terminalDataset(), dep = terminalDeparture(ds);
    expect(dep.stopIndex).toBe(0);
    const s = reduceBusSession(createBusSession(dep, NOW, undefined, ds), { type: 'start_waiting', now: NOW });
    expect(s.terminalIndices).toEqual([0, 1]);
    expect(observe(s, 1).phase).toBe('waiting');
    expect(observe(s, 2).phase).toBe('passed');
  });

  it('back-to-back GWB Bus Station platforms are one place too, and never merge with Port Authority (CodeRabbit #424)', () => {
    const base = terminalDataset();
    const gwb: Dataset = { ...base, stops: [{ id: 'G1', name: 'G1', terminal: 'GWB' }, { id: 'G2', name: 'G2', terminal: 'GWB' }, { id: 'C', name: 'C' }, { id: 'D', name: 'D' }],
      patterns: [{ ...base.patterns[0]!, stopIds: ['G1', 'G2', 'C', 'D'] }] };
    const dep = lockableTrips(gwb, { stopId: 'G1' }, NOW).find(d => d.serviceDate === '20261103')! as Departure;
    const s = reduceBusSession(createBusSession(dep, NOW, undefined, gwb), { type: 'start_waiting', now: NOW });
    expect(s.terminalIndices).toEqual([0, 1]);
    expect(observe(s, 1).phase).toBe('waiting');
    expect(observe(s, 2).phase).toBe('passed');
    const mixed: Dataset = { ...base, stops: [{ id: 'T1', name: 'T1', terminal: 'PABT' }, { id: 'G1', name: 'G1', terminal: 'GWB' }, { id: 'C', name: 'C' }, { id: 'D', name: 'D' }],
      patterns: [{ ...base.patterns[0]!, stopIds: ['T1', 'G1', 'C', 'D'] }] };
    const m = reduceBusSession(createBusSession(terminalDeparture(mixed), NOW, undefined, mixed), { type: 'start_waiting', now: NOW });
    expect(m.terminalIndices).toEqual([0]);
    expect(observe(m, 1).phase).toBe('passed');
  });

  it('a followed bus that gets a Port Authority boarding stop uses that station only (CodeRabbit #424)', () => {
    const base = terminalDataset();
    // T1 and T2 are Port Authority, G1 is the GWB Bus Station; the followed bus starts with no boarding stop.
    const ds: Dataset = { ...base, stops: [{ id: 'S', name: 'S' }, { id: 'T1', name: 'T1', terminal: 'PABT' }, { id: 'T2', name: 'T2', terminal: 'PABT' },
      { id: 'G1', name: 'G1', terminal: 'GWB' }],
      patterns: [{ ...base.patterns[0]!, stopIds: ['S', 'T1', 'T2', 'G1'] }] };
    const dep = lockableTrips(ds, { stopId: 'S' }, NOW).find(d => d.serviceDate === '20261103')! as Departure;
    const followed = createBusSession({ ...dep, stopIndex: null }, NOW, undefined, ds);
    expect(followed.terminalIndices).toBeUndefined();
    const atT1 = { ...dep, stopIndex: 1 } as Departure;
    const s = reduceBusSession(followed, { type: 'choose_stop', departure: atT1, now: NOW, terminalIndices: terminalIndicesFor(ds, atT1.pattern.stopIds, 1) });
    expect(s.terminalIndices).toEqual([1, 2]);
    expect(observe(s, 2).phase).toBe('waiting');
    expect(observe(s, 3).phase).toBe('passed');
    // Without the caller's positions, the stop-by-stop rule applies and stale ones are dropped.
    const plain = reduceBusSession({ ...followed, terminalIndices: [3] }, { type: 'choose_stop', departure: atT1, now: NOW });
    expect(plain.terminalIndices).toBeUndefined();
    expect(observe(plain, 2).phase).toBe('passed');
  });

  it('without the dataset the old stop-by-stop rule still applies', () => {
    const ds = terminalDataset(), dep = terminalDeparture(ds);
    const s = reduceBusSession(createBusSession(dep, NOW), { type: 'start_waiting', now: NOW });
    expect(s.terminalIndices).toBeUndefined();
    expect(observe(s, 1).phase).toBe('passed');
  });

  it('saves and reloads the Port Authority positions, and refuses bad ones', () => {
    const ds = terminalDataset(), dep = terminalDeparture(ds);
    const s = createBusSession(dep, NOW, undefined, ds);
    const values = new Map<string, string>();
    const store = { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => { values.set(k, v); }, removeItem: (k: string) => { values.delete(k); } };
    saveLock(store, ds, { dep, leg: { fromStopId: 'T1', toStopId: 'D', routeIds: ['R'] }, session: s }, NOW);
    expect(loadLock(store, ds, NOW)?.session.terminalIndices).toEqual([0, 1]);
    saveLock(store, ds, { dep, leg: { fromStopId: 'T1', toStopId: 'D', routeIds: ['R'] }, session: { ...s, terminalIndices: [0, 9] } }, NOW);
    expect(loadLock(store, ds, NOW)).toBeUndefined();
  });

  it('a lock saved before this update gets the Port Authority positions back on Resume', () => {
    const ds = terminalDataset(), dep = terminalDeparture(ds);
    const old = reduceBusSession(createBusSession(dep, NOW), { type: 'start_waiting', now: NOW });
    expect(old.terminalIndices).toBeUndefined();
    const values = new Map<string, string>();
    const store = { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => { values.set(k, v); }, removeItem: (k: string) => { values.delete(k); } };
    saveLock(store, ds, { dep, leg: { fromStopId: 'T1', toStopId: 'D', routeIds: ['R'] }, session: old }, NOW);
    const resumed = loadLock(store, ds, NOW)!.session;
    expect(resumed.terminalIndices).toEqual([0, 1]);
    expect(observe(resumed, 1).phase).toBe('waiting');
    expect(observe(resumed, 2).phase).toBe('passed');
  });

  it('says NJ Transit saw the bus past the stop, not that the rider reported it', () => {
    const ds = dataset(), dep = departure(ds);
    const waiting = reduceBusSession(createBusSession(dep, NOW, undefined, ds), { type: 'start_waiting', now: NOW });
    const official = observe(waiting, 2);
    expect(official.phase).toBe('passed');
    expect(backupDeadlines(ds, official, 3, NOW, 10)).toMatchObject({ show: true, reason: 'passed_official' });
    const reported = reduceBusSession(waiting, { type: 'passed_without_stopping', now: NOW });
    expect(backupDeadlines(ds, reported, 3, NOW, 10)).toMatchObject({ show: true, reason: 'passed' });
  });
});

describe('schedule-only trip pool and Earlier links', () => {
  it('keys overnight service to yesterday and excludes inactive service dates', () => {
    const ds = dataset();
    ds.trips.push({ id: 'inactive', patternId: 'P', serviceId: 'off', times: [86400, 86700, 87300, 87900] });
    ds.calendars.off = { ...ds.calendars.daily!, days: [false, false, false, false, false, false, false] };
    const rows = lockableTrips(ds, { stopId: 'B', routeIds: ['R'], directionId: 0 }, NOW);
    expect(rows.map(d => d.tripInstanceId)).toEqual(['overnight@20261103', 'overnight@20261104']);
    expect(rows[0]).toMatchObject({ departs: NOW, serviceDate: '20261103', stopIndex: 1 });
    expect(lockableTrips(ds, {}, NOW).every(d => d.stopIndex === null)).toBe(true);
    expect(lockableTrips(ds, { routeIds: ['other'] }, NOW)).toEqual([]);
    expect(lockableTrips(ds, { directionId: 1 }, NOW)).toEqual([]);
    expect(lockableTrips(ds, { stopId: 'D' }, NOW)).toEqual([]);
  });

  it('links 12:05 AM to the previous service date and fails closed on missing, wrong or ambiguous matches', () => {
    const ds = dataset(), row = { route: '165', direction: 0 as const, stop: { scheduledAt: NOW, evidence: null }, portAuthority: null };
    expect(earlierBusTrip(ds, row, 'B', NOW)?.tripInstanceId).toBe('overnight@20261103');
    expect(earlierBusTrip(ds, { ...row, route: '164' }, 'B', NOW)).toBeUndefined();
    expect(earlierBusTrip(ds, { ...row, direction: 1 }, 'B', NOW)).toBeUndefined();
    expect(earlierBusTrip(ds, row, 'A', NOW)).toBeUndefined();
    expect(earlierBusTrip(ds, { ...row, stop: { scheduledAt: null, evidence: null } }, 'B', NOW)).toBeUndefined();
    expect(earlierBusTrip(ds, { ...row, stop: { scheduledAt: NOW + 1, evidence: null } }, 'B', NOW)).toBeUndefined();
    ds.trips.push({ ...ds.trips[0]!, id: 'duplicate' });
    expect(earlierBusTrip(ds, row, 'B', NOW)).toBeUndefined();
  });

  it('still opens a late bus after midnight when its trip was due to end before midnight', () => {
    const ds = dataset(), due = Date.parse('2026-11-03T23:45:00-05:00'), now = Date.parse('2026-11-04T00:10:00-05:00');
    ds.trips = [{ id: 'late', patternId: 'P', serviceId: 'daily', times: [85200, 85500, 85800, 86280] }];
    const row = { route: '165', direction: 0 as const, stop: { scheduledAt: due, evidence: null }, portAuthority: null };
    expect(earlierBusTrip(ds, row, 'B', now)?.tripInstanceId).toBe('late@20261103');
    // An old answer never opens a trip from days ago.
    expect(earlierBusTrip(ds, row, 'B', now + 2 * 86_400_000)).toBeUndefined();
  });

  it('still opens a bus from just after midnight late on the 25-hour fall-back Sunday', () => {
    const ds = dataset(), due = Date.parse('2026-11-01T00:10:00-04:00'), now = Date.parse('2026-11-01T23:30:00-05:00');
    ds.calendars.daily!.start = '20261001';
    ds.trips = [{ id: 'early', patternId: 'P', serviceId: 'daily', times: [86_700, 87_000, 87_600, 88_200] }];
    const row = { route: '165', direction: 0 as const, stop: { scheduledAt: due, evidence: null }, portAuthority: null };
    expect(earlierBusTrip(ds, row, 'B', now)?.tripInstanceId).toBe('early@20261031');
  });

  it('distinguishes both 1:05 AM instants on the fall-back Sunday using each service date', () => {
    const ds = dataset();
    ds.trips = [
      { id: 'first-hour', patternId: 'P', serviceId: 'daily', times: [90000, 90300, 90900, 91500] },
      { id: 'second-hour', patternId: 'P', serviceId: 'daily', times: [3600, 3900, 4500, 5100] },
    ];
    const first = Date.parse('2026-11-01T05:05:00Z'), second = Date.parse('2026-11-01T06:05:00Z');
    ds.calendars.daily!.start = '20261001';
    const row = (scheduledAt: number) => ({ route: '165', direction: 0 as const, stop: { scheduledAt, evidence: null }, portAuthority: null });
    expect(earlierBusTrip(ds, row(first), 'B', second)?.tripInstanceId).toBe('first-hour@20261031');
    expect(earlierBusTrip(ds, row(second), 'B', second)?.tripInstanceId).toBe('second-hour@20261101');
  });
  it('respects calendar exceptions, pickup restrictions, loops and service rollover without changing IDs', () => {
    const ds = dataset();
    ds.patterns[0]!.stopIds = ['A', 'B', 'B', 'D'];
    ds.patterns[0]!.noPickup = [1];
    ds.calendars.daily!.removed = ['20261104'];
    expect(lockableTrips(ds, { stopId: 'B' }, NOW)).toEqual([]);
    // Preserve departuresOn's first-occurrence policy for a repeated stop.
    ds.patterns[0]!.noPickup = [];
    const rows = lockableTrips(ds, { stopId: 'B' }, NOW);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tripInstanceId: 'overnight@20261103', stopIndex: 1 });
    ds.calendars.daily!.removed = ['20261103'];
    expect(lockableTrips(ds, { stopId: 'B' }, NOW).map(d => d.tripInstanceId)).toEqual(['overnight@20261104']);
    ds.calendars.daily!.days = [false, false, false, false, false, false, false];
    ds.calendars.daily!.added = ['20261104'];
    expect(lockableTrips(ds, {}, NOW).map(d => d.tripInstanceId)).toEqual(['overnight@20261104']);
  });

  it('uses GTFS noon-minus-12-hours in the spring gap instead of inventing a wall-clock match', () => {
    const ds = dataset(), now = Date.parse('2027-03-14T07:05:00Z');
    ds.calendars.daily = { ...ds.calendars.daily!, start: '20270301', end: '20270331' };
    ds.trips = [{ id: 'spring', patternId: 'P', serviceId: 'daily', times: [7200, 7500, 8100, 8700] }];
    const row = (scheduledAt: number) => ({ route: '165', direction: 0 as const, stop: { scheduledAt, evidence: null }, portAuthority: null });
    expect(earlierBusTrip(ds, row(Date.parse('2027-03-14T06:05:00Z')), 'B', now)?.tripInstanceId).toBe('spring@20270314');
    expect(earlierBusTrip(ds, row(now), 'B', now)).toBeUndefined();
  });

});

it('can lock a GTFS trip leaving today on tomorrow’s spring-forward service date', () => {
  const ds = dataset();
  ds.calendars.daily!.start = ds.calendars.daily!.end = '20270314';
  ds.trips[0]!.times = [600, 1200, 3600, 4200];
  const night = Date.parse('2027-03-14T03:36:00Z'); // Saturday 10:36 PM Eastern
  const early = { tripInstanceId: 'overnight@20270314', departs: Date.parse('2027-03-14T04:10:00Z') };
  expect(lockableTrips(ds, { stopId: 'A' }, night)).toMatchObject([early]);
  expect(lockableTrips(ds, {}, night)).toMatchObject([{ ...early, stopIndex: null }]);
  expect(lockableTrips(ds, { stopId: 'C' }, night)).toEqual([]); // this stop departs Sunday
});
