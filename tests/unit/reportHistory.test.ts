import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { demoDataset } from '../../src/data/demo';
import { clampFutureStamps, createBusSession, reduceBusSession, type BusSession, type BusSessionEvent } from '../../src/domain/busLock';
import { clearHistory, HISTORY_CLEAR_KEY, HISTORY_KEY, KEEP_DAYS, loadHistory, pruneHistory, recordSession, sameHistory, summarize, type PastReport } from '../../src/domain/reportHistory';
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
    // Two rides have no single middle: the figure is halfway between them, not the lower one (Jan 1, 2027).
    expect(sum.arrived).toEqual({ count: 2, medianMin: 6, minMin: 2, maxMin: 9 });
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

  it('counts Christmas Eve and New Year\'s Eve as the ordinary weekdays they are', () => {
    const official = structuredClone(ds);
    delete official.meta.transcribed;
    official.meta.realtime = { provider: 'njt-bus-g2' };
    const store = memory(), usual = sameBus('20261021');
    recordSession(store, official, ride(usual, 'a', arrived(2)), usual.departs + 10 * MIN);
    const saved = loadHistory(store, usual.departs + 20 * MIN);
    expect(summarize(official, saved, sameBus('20261224'))?.rides).toBe(1);
    expect(summarize(official, saved, sameBus('20261231'))?.rides).toBe(1);
    expect(summarize(official, saved, sameBus('20261225'))).toBeUndefined();
    // A Christmas Eve ride an older copy of the app filed as a holiday counts too.
    const eve = saved.map(report => ({ ...report, dayType: 'holiday' as const, date: '20261224' }));
    expect(summarize(official, eve, sameBus('20261230'))?.rides).toBe(1);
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
  expect(clearHistory(store, [session])).toBe(true);
  session = reduceBusSession(session, { type: 'capacity', level: 'standing', now: dep.departs + 5 * MIN });
  expect(recordSession(store, ds, session, dep.departs + 5 * MIN).map((r) => r.kind)).toEqual(['capacity']);
  const resumed = JSON.parse(JSON.stringify(session));
  expect(recordSession(store, ds, resumed, dep.departs + 6 * MIN).map((r) => r.kind)).toEqual(['capacity']);
  expect(session.reports.map((r) => r.kind)).toEqual(['arrived', 'capacity']); // keep current ride evidence
  expect(clearHistory({ ...store, setItem: () => { throw new Error('blocked'); } }, [session])).toBe(false);
  expect(loadHistory(store, dep.departs + 7 * MIN)).toHaveLength(1); // a failed Clear removes nothing
});

it('clearing names reports, never a time, so a wrong clock cannot hide later reports (Codex review of #455)', () => {
  const store = memory(), dep = sameBus('20261104');
  const session = ride(dep, 'fast-clock', arrived(30)); // stamped by a clock 25 minutes fast
  recordSession(store, ds, session, dep.departs + 31 * MIN);
  expect(clearHistory(store, [session])).toBe(true);
  expect(JSON.parse(store.getItem(HISTORY_CLEAR_KEY)!)).not.toHaveProperty('at');
  // After the clock is fixed, a new ride's report made "before" the old stamp is kept.
  expect(recordSession(store, ds, ride(dep, 'after-fix', arrived(6)), dep.departs + 7 * MIN)).toHaveLength(1);
  store.setItem(HISTORY_CLEAR_KEY, 'damaged');
  expect(recordSession(store, ds, ride(dep, 'after-damage', arrived(8)), dep.departs + 9 * MIN)).toHaveLength(2);
});

it('cleared reports stay cleared after a clock correction pulls them back or Resume brings the ride back (Codex review of #455)', () => {
  const store = memory(), dep = sameBus('20261104');
  const session = ride(dep, 'fast-clock', arrived(10)); // saved while the clock ran 6 minutes ahead
  recordSession(store, ds, session, dep.departs + 11 * MIN);
  expect(clearHistory(store, [session])).toBe(true);
  const now = dep.departs + 4 * MIN; // the corrected clock
  const resumed = clampFutureStamps(JSON.parse(JSON.stringify(session)) as BusSession, now + 2 * MIN);
  expect(recordSession(store, ds, resumed, now + 2 * MIN)).toEqual([]);
  expect(recordSession(store, ds, session, dep.departs + 12 * MIN)).toEqual([]); // nor once the clock passes its old time
  const later = reduceBusSession(resumed, { type: 'capacity', level: 'seats', now: now + 3 * MIN });
  expect(recordSession(store, ds, later, now + 3 * MIN).map((r) => r.kind)).toEqual(['capacity']); // the ride's new report is kept
});

it('a second Clear keeps what the first Clear removed (Codex review of #455)', () => {
  const store = memory(), dep = sameBus('20261104');
  const held = ride(dep, 'held-in-other-tab', arrived(3)); // another tab still holds this ride
  recordSession(store, ds, held, dep.departs + 4 * MIN);
  expect(clearHistory(store, [held])).toBe(true);
  expect(clearHistory(store, [])).toBe(true); // this tab no longer holds the ride
  expect(recordSession(store, ds, held, dep.departs + 5 * MIN)).toEqual([]);
});

it('two tabs on the same ride keep both of their different reports (Codex review of #455)', () => {
  const store = memory(), dep = sameBus('20261104');
  const base = ride(dep, 'shared', arrived(3));
  const tabA = reduceBusSession(base, { type: 'capacity', level: 'seats', now: dep.departs + 4 * MIN });
  const tabB = reduceBusSession(JSON.parse(JSON.stringify(base)) as BusSession, { type: 'capacity', level: 'full', now: dep.departs + 5 * MIN });
  recordSession(store, ds, tabA, dep.departs + 4 * MIN);
  expect(recordSession(store, ds, tabB, dep.departs + 5 * MIN).map((r) => r.capacity).filter(Boolean)).toEqual(['seats', 'full']);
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

it('a report saved before #455 keeps its identity when a clock correction pulls it back (Codex review of #455)', () => {
  const store = memory(), dep = sameBus('20261104');
  const session = ride(dep, 'legacy', arrived(3));
  const legacy = { ...session, reports: session.reports.map(({ id: _id, ...r }) => r) } as BusSession; // no id, as before #455
  recordSession(store, ds, legacy, dep.departs + 4 * MIN);
  const stored = JSON.parse(store.getItem(HISTORY_KEY)!) as Record<string, unknown>[];
  store.setItem(HISTORY_KEY, JSON.stringify(stored.map(({ id: _id, ...p }) => p))); // history saved before #455 too
  const back = dep.departs + MIN;
  expect(recordSession(store, ds, clampFutureStamps(legacy, back), back)).toHaveLength(1);
  expect(clearHistory(store, [])).toBe(true);
  expect(recordSession(store, ds, clampFutureStamps(legacy, back), back + MIN)).toEqual([]);
});

it('a new, different crowding answer made after a clock correction is kept (Codex review of #455)', () => {
  const store = memory(), dep = sameBus('20261104');
  const session = ride(dep, 'seats-then-standing', arrived(5), seats); // seats reported at departs + 6 min
  recordSession(store, ds, session, dep.departs + 7 * MIN);
  const back = dep.departs + 2 * MIN;
  const later = reduceBusSession(clampFutureStamps(session, back), { type: 'capacity', level: 'standing', now: back + MIN });
  expect(recordSession(store, ds, later, back + MIN).map((r) => r.capacity).filter(Boolean)).toEqual(['seats', 'standing']);
});

it('old number-only clear times still load, and the cleared list stays small', () => {
  const store = memory(), dep = sameBus('20261104');
  const session = ride(dep, 'printed-mode', arrived(3));
  recordSession(store, ds, session, dep.departs + 4 * MIN);
  store.setItem(HISTORY_CLEAR_KEY, String(dep.departs + 5 * MIN)); // a phone cleared before #455
  expect(loadHistory(store, dep.departs + 6 * MIN)).toEqual([]);
  expect(recordSession(store, ds, ride(dep, 'after-old-clear', arrived(7)), dep.departs + 8 * MIN)).toHaveLength(1);
  expect(clearHistory(store, [session], dep.departs + 9 * MIN)).toBe(true);
  // The old time is turned into the reports it hid, so a later clock correction can never hide new ones by it.
  expect(JSON.parse(store.getItem(HISTORY_CLEAR_KEY)!)).not.toHaveProperty('at');
  expect(recordSession(store, ds, session, dep.departs + 10 * MIN)).toEqual([]);
  const old = Array.from({ length: 2500 }, (_, i) => `s${i}|arrived|${dep.departs - (i < 100 ? 200 : 1) * 86_400_000}`);
  store.setItem(HISTORY_CLEAR_KEY, JSON.stringify({ ids: old }));
  expect(clearHistory(store, [], dep.departs)).toBe(true);
  expect(JSON.parse(store.getItem(HISTORY_CLEAR_KEY)!).ids).toHaveLength(2000); // older than 180 days dropped, then capped
});

it('a clock rollback never hides a newer crowding answer or drops a repeated one (Codex review of #455)', () => {
  const store = memory(), dep = sameBus('20261104'), next = sameBus('20261028');
  let session = ride(dep, 'rollback', arrived(5), seats); // Seats at departs + 6 min, with the clock ahead
  recordSession(store, ds, session, dep.departs + 7 * MIN);
  const back = dep.departs + 2 * MIN;
  session = reduceBusSession(clampFutureStamps(session, back), { type: 'capacity', level: 'standing', now: back + MIN });
  const kept = recordSession(store, ds, session, back + MIN);
  // The first answer keeps its fast stamp in history, after the newer one: the later answer still wins.
  const answers = kept.filter((r) => r.capacity);
  expect(answers.map((r) => r.capacity)).toEqual(['seats', 'standing']);
  expect(answers[0]!.reportedAt).toBeGreaterThan(answers[1]!.reportedAt);
  expect(summarize(ds, kept, next)!.capacity).toEqual({ seats: 0, standing: 1, full: 0 });
  expect(summarize(ds, loadHistory(store, back + MIN), next)!.capacity).toEqual({ seats: 0, standing: 1, full: 0 });
  session = reduceBusSession(session, { type: 'capacity', level: 'seats', now: back + 2 * MIN });
  const h = recordSession(store, ds, session, back + 2 * MIN);
  expect(h.map((r) => r.capacity).filter(Boolean)).toEqual(['seats', 'standing', 'seats']);
  expect(summarize(ds, h, next)!.capacity).toEqual({ seats: 1, standing: 0, full: 0 });
});

it('two crowding answers in the same clock tick keep the later one in history too (Codex review of #455)', () => {
  const store = memory(), dep = sameBus('20261104'), at = dep.departs + 6 * MIN;
  let session = ride(dep, 'same-tick', arrived(5), seats);
  recordSession(store, ds, session, at);
  session = reduceBusSession(session, { type: 'capacity', level: 'full', now: at }); // tapped before the next tick
  const h = recordSession(store, ds, session, at);
  expect(h.map((r) => r.capacity).filter(Boolean)).toEqual(['full']);
  expect(loadHistory(store, at).map((r) => r.capacity).filter(Boolean)).toEqual(['full']);
});

it('a Clear made before #455 on a fast phone never hides reports made after a clock correction (Codex review of #455)', () => {
  const store = memory(), dep = sameBus('20261104');
  const old = ride(dep, 'before-clear', arrived(3)); // reported at departs + 3 min on the fast clock
  store.setItem(HISTORY_CLEAR_KEY, String(dep.departs + 10 * MIN)); // cleared then, 5 minutes fast
  const back = dep.departs + 5 * MIN; // the corrected clock is 5 minutes behind the Clear
  pruneHistory(store, back, [old]);
  expect(JSON.parse(store.getItem(HISTORY_CLEAR_KEY)!)).not.toHaveProperty('at');
  expect(recordSession(store, ds, old, back)).toEqual([]); // what the Clear removed stays removed
  const after = ride(dep, 'after-correction', arrived(6)); // a new ride report at departs + 6 min, before the old Clear time
  expect(recordSession(store, ds, after, dep.departs + 7 * MIN)).toHaveLength(1);
});

it('a damaged saved ride never stops the old Clear from being named, or a new Clear (Codex review of #455)', () => {
  const store = memory(), dep = sameBus('20261104');
  const old = ride(dep, 'before-clear', arrived(3));
  const damaged = { ...old, id: 'damaged', reports: [null, { kind: 'arrived' }, { ...old.reports[0], id: 42 }, ...old.reports] } as unknown as BusSession; // id 42: a damaged id
  store.setItem(HISTORY_CLEAR_KEY, String(dep.departs + 10 * MIN));
  expect(() => pruneHistory(store, dep.departs + 5 * MIN, [damaged, { reports: null } as unknown as BusSession])).not.toThrow();
  expect(JSON.parse(store.getItem(HISTORY_CLEAR_KEY)!).ids).toHaveLength(1); // the good report is still named
  expect(clearHistory(store, [damaged], dep.departs + 6 * MIN)).toBe(true);
});

it('treats a report whose time a clock correction moved as a change, so the screen shows the corrected delay (Greptile review of #455)', () => {
  const before: PastReport = { session: 's1', routeId: '165', stopId: 'x', slot: 480, dayType: 'weekday', date: '20261214', kind: 'arrived', atMin: 6, reportedAt: 1_000_000, id: 'r1' };
  const corrected: PastReport = { ...before, atMin: 4, reportedAt: 880_000 };
  expect(sameHistory([before], [{ ...before }])).toBe(true);
  expect(sameHistory([corrected], [before])).toBe(false);
  expect(sameHistory([before, corrected], [before])).toBe(false);
});
