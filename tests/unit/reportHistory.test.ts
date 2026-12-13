import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { demoDataset } from '../../src/data/demo';
import { clampFutureStamps, createBusSession, reduceBusSession, type BusSession, type BusSessionEvent } from '../../src/domain/busLock';
import { clearHistory, HISTORY_CLEAR_KEY, HISTORY_KEY, KEEP_DAYS, loadHistory, pruneHistory, recordSession, summarize } from '../../src/domain/reportHistory';
import { departuresOn } from '../../src/domain/schedule';
import type { Dataset, Departure } from '../../src/domain/types';
import { strings } from '../../src/ui/i18n';

const ds = JSON.parse(readFileSync(join(__dirname, '../../public/data/corridor.json'), 'utf8')) as Dataset;
const MIN = 60_000;
// The same scheduled bus (first weekday 165 from N19) on three Wednesdays and one Saturday.
const depOn = (date: string) => departuresOn(ds, { stopId: 'N19', toStopId: 'PABT', date }).find((d) => d.route.shortName === '165')!;
const first = depOn('20261104');
const sameBus = (date: string): Departure => departuresOn(ds, { stopId: 'N19', toStopId: 'PABT', date }).find((d) => d.tripId === first.tripId)!;
const ride = (dep: Departure, id: string, ...events: ((d: Departure) => BusSessionEvent)[]): BusSession =>
  events.reduce((s, e) => reduceBusSession(s, e(dep)), reduceBusSession(createBusSession(dep, dep.departs - 5 * MIN, id), { type: 'start_waiting', now: dep.departs - 5 * MIN }));
const arrived = (late: number) => (d: Departure): BusSessionEvent => ({ type: 'arrived', now: d.departs + late * MIN });
const seats = (d: Departure): BusSessionEvent => ({ type: 'capacity', level: 'seats', now: d.departs + 6 * MIN });
const noBus = (late: number) => (d: Departure): BusSessionEvent => ({ type: 'no_bus', now: d.departs + late * MIN });
function memory() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m };
}

describe('personal report history (issue #57)', () => {
  it('keeps each report once, summarises past rides of the same scheduled bus, and leaves today out', () => {
    const store = memory();
    const d1 = sameBus('20261021'), d2 = sameBus('20261028'), today = sameBus('20261104');
    recordSession(store, ds, ride(d1, 'a', arrived(2), seats), d1.departs + 10 * MIN);
    const s2 = ride(d2, 'b', noBus(3), arrived(9));
    recordSession(store, ds, s2, d2.departs + 10 * MIN);
    recordSession(store, ds, s2, d2.departs + 11 * MIN); // the same session again adds nothing
    recordSession(store, ds, ride(today, 'c', arrived(30)), today.departs + 31 * MIN);
    const h = loadHistory(store, today.departs + 40 * MIN);
    expect(h).toHaveLength(5);
    const sum = summarize(ds, h, today, 'c')!;
    expect(sum).toMatchObject({ rides: 2, firstDate: '20261021', lastDate: '20261028', passed: 0, noBus: 1, capacity: { seats: 1, standing: 0, full: 0 } });
    expect(sum.arrived).toEqual({ count: 2, medianMin: 2, minMin: 2, maxMin: 9 });
    // Today's run is never counted, even after its lock ends.
    expect(summarize(ds, h, today)!.rides).toBe(2);
    // A Saturday bus at another time is a different bus.
    const sat = departuresOn(ds, { stopId: 'N19', toStopId: 'PABT', date: '20261107' })[0]!;
    expect(summarize(ds, h, sat)).toBeUndefined();
  });

  it('files an official overnight holiday ride under its service date and keeps legacy holiday rides out of weekdays', () => {
    const official = structuredClone(ds);
    delete official.meta.transcribed;
    official.meta.realtime = { provider: 'njt-bus-g2' };
    const holiday = { ...sameBus('20261126'), departs: Date.parse('2026-11-27T05:05:00Z') };
    const store = memory();
    const saved = recordSession(store, official, ride(holiday, 'holiday', arrived(1)), holiday.departs + 2 * MIN);
    expect(saved).toMatchObject([{ dayType: 'holiday', date: '20261126' }]);
    expect(loadHistory(store, holiday.departs + 2 * MIN)).toEqual(saved);
    const legacy = saved.map(report => ({ ...report, dayType: 'weekday' as const }));
    expect(summarize(official, legacy, sameBus('20261202'))).toBeUndefined();
    expect(summarize(official, legacy, sameBus('20261225'))?.rides).toBe(1);
  });

  it('never keeps the demo, drops damaged and old entries, and can be cleared', () => {
    const store = memory();
    const demoDep = departuresOn(demoDataset, { stopId: demoDataset.stops[0]!.id, date: '20261104' })[0];
    if (demoDep) expect(recordSession(store, demoDataset, ride(demoDep, 'd', arrived(1)), demoDep.departs + 5 * MIN)).toEqual([]);
    const d1 = sameBus('20261021');
    recordSession(store, ds, ride(d1, 'a', arrived(2)), d1.departs + 10 * MIN);
    const good = JSON.parse(store.m.get(HISTORY_KEY)!);
    store.m.set(HISTORY_KEY, JSON.stringify([...good, { ...good[0], kind: 'boarded' }, { ...good[0], slot: 'x' }, { ...good[0], kind: 'capacity' }, null, 5]));
    expect(loadHistory(store, d1.departs + 20 * MIN)).toHaveLength(1);
    expect(loadHistory(store, d1.departs + (KEEP_DAYS + 1) * 86_400_000)).toHaveLength(0);
    // Old and damaged entries are also removed from storage, not just hidden.
    pruneHistory(store, d1.departs + (KEEP_DAYS + 1) * 86_400_000);
    expect(JSON.parse(store.m.get(HISTORY_KEY)!)).toEqual([]);
    // A printed-timetable holiday (Thanksgiving) runs its own schedule: not filed as the weekday bus.
    const thanksgiving = sameBus('20261126');
    expect(thanksgiving).toBeDefined();
    expect(recordSession(store, ds, ride(thanksgiving, 'h', arrived(1)), thanksgiving.departs + 5 * MIN)).toEqual([]);
    store.m.set(HISTORY_KEY, '{oops');
    expect(loadHistory(store, d1.departs)).toEqual([]);
    clearHistory(store);
    expect(store.m.has(HISTORY_KEY)).toBe(false);
  });

  it('keeps no position, only the stop and minutes', () => {
    const store = memory();
    const d1 = sameBus('20261021');
    const s = reduceBusSession(ride(d1, 'a', arrived(2)), { type: 'observation', obs: { tripInstanceId: d1.tripInstanceId, vehicleId: 'v', observedAt: d1.departs, lat: 40.9, lon: -74.0 }, source: 'official', receivedAt: d1.departs });
    recordSession(store, ds, s, d1.departs + 10 * MIN);
    expect(store.m.get(HISTORY_KEY)).not.toMatch(/lat|lon|40\\.9|vehicle/);
  });

  it('reads naturally in English and Spanish', () => {
    expect(strings.en.history.arrived(2, 2, 2, 9)).toBe('You pressed "Bus arrived" twice: 2 min after the scheduled time and 9 min after the scheduled time.');
    expect(strings.en.history.arrived(3, 2, 0, 9)).toBe('You pressed "Bus arrived" 3 times: typically 2 min after the scheduled time (from the scheduled time to 9 min after).');
    expect(strings.en.history.arrived(1, -1, -1, -1)).toBe('You pressed "Bus arrived" once, 1 min before the scheduled time.');
    expect(strings.es.history.noBus(1)).toBe('Marcaste «Todavía no llega» una vez.');
    expect(Object.keys(strings.es.history).sort()).toEqual(Object.keys(strings.en.history).sort());
  });
});

it('does not resurrect cleared reports from an active or resumed ride', () => {
  const store = memory(), dep = sameBus('20261104');
  let session = ride(dep, 'active', arrived(2));
  recordSession(store, ds, session, dep.departs + 3 * MIN);
  expect(clearHistory(store, dep.departs + 4 * MIN)).toBe(true);
  session = reduceBusSession(session, { type: 'capacity', level: 'standing', now: dep.departs + 5 * MIN });
  expect(recordSession(store, ds, session, dep.departs + 5 * MIN).map((r) => r.kind)).toEqual(['capacity']);
  const resumed = JSON.parse(JSON.stringify(session));
  expect(recordSession(store, ds, resumed, dep.departs + 6 * MIN).map((r) => r.kind)).toEqual(['capacity']);
  expect(session.reports.map((r) => r.kind)).toEqual(['arrived', 'capacity']); // keep current ride evidence
  expect(clearHistory({ ...store, setItem: () => { throw new Error('blocked'); } }, dep.departs + 7 * MIN)).toBe(false);
});

it('a future demo clock cannot suppress subsequent real reports, and malformed boundaries recover', () => {
  const store = memory(), dep = sameBus('20261104');
  const realNow = dep.departs + 4 * MIN;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(realNow);
  try {
    expect(clearHistory(store, realNow + 86_400_000)).toBe(true);
    expect(Number(store.getItem(HISTORY_CLEAR_KEY))).toBe(realNow);
    const session = ride(dep, 'after-clear', arrived(5));
    expect(recordSession(store, ds, session, realNow + 2 * MIN)).toHaveLength(1);
    store.setItem(HISTORY_CLEAR_KEY, 'damaged');
    expect(recordSession(store, ds, ride(dep, 'after-damage', arrived(6)), realNow + 3 * MIN)).toHaveLength(2);
  } finally { clock.mockRestore(); }
});

it('on a slow phone, clearing uses the corrected clock, so earlier reports from the ride stay deleted (Codex review of #455)', () => {
  const store = memory(), dep = sameBus('20261104');
  const corrected = dep.departs + 4 * MIN; // Dale's corrected time; the phone itself reads 3 minutes slow
  const clock = vi.spyOn(Date, 'now').mockReturnValue(corrected - 3 * MIN);
  try {
    let session = ride(dep, 'slow-phone', arrived(3)); // reported at departs + 3 min in the corrected clock
    recordSession(store, ds, session, dep.departs + 3.5 * MIN);
    expect(clearHistory(store, corrected, corrected)).toBe(true);
    session = reduceBusSession(session, { type: 'capacity', level: 'standing', now: corrected + MIN });
    expect(recordSession(store, ds, session, corrected + MIN).map((r) => r.kind)).toEqual(['capacity']);
  } finally { clock.mockRestore(); }
});

it('a report pulled back to now after a clock correction is not stored twice (Codex review of #455)', () => {
  const store = memory(), dep = sameBus('20261104');
  const session = ride(dep, 'fast-then-fixed', arrived(3));
  recordSession(store, ds, session, dep.departs + 4 * MIN);
  // The correction changes: the app clock is now 2 minutes before the stored report, which the session pulls back.
  const back = dep.departs + MIN;
  const pulled = clampFutureStamps(session, back);
  expect(pulled.reports[0]!.reportedAt).toBe(back);
  expect(recordSession(store, ds, pulled, back)).toHaveLength(1);
  // Neon review of #455: once the clock passes the stored time, the pulled-back copy still is not added.
  expect(recordSession(store, ds, pulled, dep.departs + 5 * MIN)).toHaveLength(1);
});

it('a new, different crowding answer made after a clock correction is kept (Codex review of #455)', () => {
  const store = memory(), dep = sameBus('20261104');
  const session = ride(dep, 'seats-then-standing', arrived(5), seats); // seats reported at departs + 6 min
  recordSession(store, ds, session, dep.departs + 7 * MIN);
  const back = dep.departs + 2 * MIN;
  const later = reduceBusSession(clampFutureStamps(session, back), { type: 'capacity', level: 'standing', now: back + MIN });
  expect(recordSession(store, ds, later, back + MIN).map((r) => r.capacity).filter(Boolean)).toEqual(['seats', 'standing']);
});

it('clearing covers reports still held in the ride, so Resume after a clock correction cannot bring them back (Codex review of #455)', () => {
  const store = memory(), dep = sameBus('20261104');
  const session = ride(dep, 'fast-clock', arrived(10)); // saved while the clock ran 6 minutes ahead
  recordSession(store, ds, session, dep.departs + 11 * MIN);
  const now = dep.departs + 4 * MIN; // the corrected clock
  expect(clearHistory(store, now, now, session.reports.map((r) => r.reportedAt))).toBe(true);
  const resumed = clampFutureStamps(JSON.parse(JSON.stringify(session)) as BusSession, now + 2 * MIN);
  expect(recordSession(store, ds, resumed, now + 2 * MIN)).toEqual([]);
  // A damaged time far in the future cannot hide all later reports.
  const other = memory();
  expect(clearHistory(other, now, now, [now + 2 * 86_400_000])).toBe(true);
  expect(Number(other.getItem(HISTORY_CLEAR_KEY))).toBe(now);
});
