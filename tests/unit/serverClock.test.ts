import { afterEach, expect, it, vi } from 'vitest';
import { CLOCK_SKEW_IGNORE_MS, LIVE_ANSWERED_AT_HEADER, serverClockOffset } from '../../src/domain/serverClock';
import { liveNow, noteServerClock, onServerClockChange, reloadServerClock, resetServerClock, serverNow, serverOffset } from '../../src/data/appClock';
import { departureEvidence, type DepartureBatch } from '../../src/domain/liveDepartures';
import { loadNyLive, nyLiveEvidence } from '../../src/data/nyNow';
import type { DepartureRequest } from '../../src/domain/liveDepartures';
import { nyNowCandidates, nyNowDepartures, nyNowWindow } from '../../src/domain/nyNow';
import { CORRIDOR_LINES } from '../../src/domain/corridor';
import { NY_API, NY_NOW, NY_ORIGIN, nyAt, nyDataset, nyPacket, nyTrip, prediction } from '../helpers/nyNow';

const MIN = 60_000;
afterEach(() => { resetServerClock(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('measures how far the phone clock is off from the Worker, ignoring network-sized gaps and broken headers', () => {
  const sent = 1_765_600_000_000;
  expect(serverClockOffset(String(sent), sent + 3 * MIN)).toBe(-3 * MIN); // phone 3 minutes fast
  expect(serverClockOffset(String(sent), sent - 5 * MIN)).toBe(5 * MIN); // phone 5 minutes slow
  expect(serverClockOffset(String(sent), sent + CLOCK_SKEW_IGNORE_MS)).toBe(0);
  expect(serverClockOffset(String(sent), sent - 9_000)).toBe(0);
  expect(serverClockOffset(null, sent)).toBeUndefined();
  expect(serverClockOffset('', sent)).toBeUndefined();
  expect(serverClockOffset('soon', sent)).toBeUndefined();
  expect(serverClockOffset(String(Math.floor(sent / 1000)), sent)).toBeUndefined(); // seconds, not milliseconds
  expect(serverClockOffset(String(sent), sent + 2 * 86_400_000)).toBeUndefined(); // over a day off: distrust the header
});

it('moves the app clock once the Worker shows the phone is off, and judges the first answer by the corrected time', () => {
  vi.useFakeTimers(); vi.setSystemTime(NY_NOW - 3 * MIN); // the phone clock runs 3 minutes slow
  const changes = vi.fn(); onServerClockChange(changes);
  const shown = serverNow(Date.now());
  expect(shown).toBe(NY_NOW - 3 * MIN);
  noteServerClock(String(NY_NOW));
  expect(liveNow(shown)).toBe(NY_NOW);
  expect(serverOffset()).toBe(3 * MIN);
  expect(changes).toHaveBeenCalledTimes(1);
  expect(serverNow(Date.now())).toBe(NY_NOW);
  noteServerClock(null); // no header: keep what was learned
  expect(serverOffset()).toBe(3 * MIN);
  expect(changes).toHaveBeenCalledTimes(1);
});

it('never moves a pinned demo or test clock', () => {
  vi.useFakeTimers(); vi.setSystemTime(NY_NOW - 3 * MIN);
  vi.stubGlobal('location', { search: '?now=2026-11-04T07:50' });
  noteServerClock(String(NY_NOW));
  expect(liveNow(NY_NOW - 3 * MIN)).toBe(NY_NOW - 3 * MIN);
  expect(serverOffset()).toBe(0);
});

const lines = new Set(CORRIDOR_LINES);
const window = nyNowWindow('now', NY_NOW)!;
const queriesOf = (url: URL | RequestInfo): DepartureRequest[] => JSON.parse(new URL(String(url)).searchParams.get('q')!);

it.each([['3 minutes slow', -3 * MIN], ['5 minutes fast', 5 * MIN]])('keeps a live boarding time when the phone clock is %s', async (_, skew) => {
  vi.useFakeTimers(); vi.setSystemTime(NY_NOW + skew);
  const ds = nyDataset(2, [nyTrip('bus', [40, 90])]);
  const rows = nyNowDepartures(ds, nyNowCandidates(ds, NY_ORIGIN).stops.map(stop => stop.id), window, lines);
  const answer = (url: URL | RequestInfo) => {
    const body = nyPacket(ds, queriesOf(url), q => ({ updatedAt: nyAt(-2 / 3), departure: prediction(nyAt(44), q.stopIndex) }));
    return Response.json(body, { headers: { [LIVE_ANSWERED_AT_HEADER]: String(NY_NOW) } });
  };
  const live = await loadNyLive(ds, rows, NY_API, () => serverNow(Date.now()), new AbortController().signal, async url => answer(url));
  expect(live.failedTrips.size).toBe(0);
  expect(nyLiveEvidence(live, rows[0]!, serverNow(Date.now()))).toMatchObject({ kind: 'live', boarding: { at: nyAt(44) } });
});

it('does not count the phone fixing its own clock as a new correction (Codex review of #455)', () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NY_NOW - 3 * MIN); // phone 3 minutes slow
  noteServerClock(String(NY_NOW));
  const shown = serverNow(Date.now());
  expect(shown).toBe(NY_NOW);
  vi.setSystemTime(NY_NOW); // the phone sets its own time right before the next answer arrives
  noteServerClock(String(NY_NOW));
  expect(liveNow(shown)).toBe(NY_NOW); // not 3 minutes late
  expect(serverOffset()).toBe(0);
});

it('keeps the correction across a reload, but not for a pinned clock or after a week (Codex review of #455)', () => {
  const saved = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => { saved.set(k, v); }, removeItem: (k: string) => { saved.delete(k); } });
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NY_NOW + 5 * MIN); // phone 5 minutes fast
  noteServerClock(String(NY_NOW));
  reloadServerClock();
  expect(serverOffset()).toBe(-5 * MIN);
  expect(serverNow(Date.now())).toBe(NY_NOW);
  vi.setSystemTime(NY_NOW + 5 * MIN + 8 * 86_400_000);
  reloadServerClock();
  expect(serverOffset()).toBe(0);
  vi.setSystemTime(NY_NOW + 5 * MIN);
  reloadServerClock();
  expect(serverOffset()).toBe(-5 * MIN);
  vi.stubGlobal('location', { search: '?now=2026-11-04T07:50' });
  reloadServerClock();
  expect(serverOffset()).toBe(0);
});

it('drops a week-old correction while the page stays open, not only on reload (Codex review of #455)', () => {
  const saved = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => { saved.set(k, v); }, removeItem: (k: string) => { saved.delete(k); } });
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NY_NOW + 5 * MIN); // phone 5 minutes fast
  noteServerClock(String(NY_NOW));
  vi.setSystemTime(NY_NOW + 5 * MIN + 6 * 86_400_000); // six days, no new answer: still the phone's correction
  expect(serverNow(Date.now())).toBe(NY_NOW + 6 * 86_400_000);
  vi.setSystemTime(NY_NOW + 8 * 86_400_000); // eight days later the phone was fixed, and no answer confirmed the old one
  expect(serverNow(Date.now())).toBe(NY_NOW + 8 * 86_400_000); // not 5 minutes early
  expect(serverOffset()).toBe(0);
  expect(saved.size).toBe(0);
});

const fakeStorage = () => {
  const saved = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => { saved.set(k, v); }, removeItem: (k: string) => { saved.delete(k); } });
  return saved;
};

it('judges a live answer by the actual time its body arrived, not the last clock tick, but never moves a pinned clock (Codex review of #455)', () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NY_NOW - 3 * MIN); // phone 3 minutes slow
  noteServerClock(String(NY_NOW));
  const shown = serverNow(Date.now()); // the last tick drew NY_NOW
  vi.setSystemTime(NY_NOW - 3 * MIN + 20_000); // the next answer's headers come 20 seconds after that tick
  noteServerClock(String(NY_NOW + 20_000));
  vi.setSystemTime(NY_NOW - 3 * MIN + 25_000); // and its body 5 seconds later
  expect(liveNow(shown)).toBe(NY_NOW + 25_000);
  vi.stubGlobal('location', { search: '?now=2026-11-04T07:50' });
  expect(liveNow(shown)).toBe(shown);
});

it('keeps a newer correction another tab saved when this tab\'s copy expires (Codex review of #455)', () => {
  const saved = fakeStorage();
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NY_NOW + 5 * MIN); // phone 5 minutes fast
  noteServerClock(String(NY_NOW));
  const week = 7 * 86_400_000;
  // Six days later another tab learns the same correction and saves it; this tab has heard nothing new.
  saved.set('arriba.serverClock.v1', JSON.stringify({ offsetMs: -5 * MIN, learnedAt: NY_NOW + 6 * 86_400_000 }));
  vi.setSystemTime(NY_NOW + 5 * MIN + week + 60_000); // this tab's copy is now over a week old
  expect(serverOffset()).toBe(-5 * MIN);
  expect(saved.size).toBe(1);
  vi.setSystemTime(NY_NOW + 5 * MIN + 6 * 86_400_000 + week + 60_000); // now the other tab's copy is old too
  expect(serverOffset()).toBe(0);
  expect(saved.size).toBe(0);
});

it('renews the week each time an answer confirms the same correction (Codex review of #455)', () => {
  fakeStorage();
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NY_NOW + 5 * MIN);
  const changes = vi.fn(); onServerClockChange(changes);
  noteServerClock(String(NY_NOW));
  vi.setSystemTime(NY_NOW + 5 * MIN + 6 * 86_400_000);
  noteServerClock(String(NY_NOW + 6 * 86_400_000)); // same 5 minutes, confirmed on day six
  expect(changes).toHaveBeenCalledTimes(1); // nothing new to redraw
  vi.setSystemTime(NY_NOW + 5 * MIN + 10 * 86_400_000); // day ten: four days after the last answer
  expect(serverOffset()).toBe(-5 * MIN);
  reloadServerClock();
  expect(serverOffset()).toBe(-5 * MIN);
});

it('keeps the time an answer was judged at, so rows do not show a report that expired before it arrived (Codex review of #455)', () => {
  const at = NY_NOW, feed = { state: 'ok' as const, timestamp: at - 60_000 };
  const batch = { v: 1, source: 'njt', feedVersion: 'f', receivedAt: at - 60_000, vehicles: feed, updates: feed, judgedAt: at, items: [] } as unknown as DepartureBatch;
  const item = { query: { tripId: 'T', serviceDate: '20261104', stopIndex: 0, toStopIndex: 1 }, cancelledAt: at - 120_500 } as never;
  // The last tick was 30 seconds before the answer arrived; the cancellation was still under two minutes old then.
  expect(departureEvidence(batch, item, at - 30_000).kind).not.toBe('cancelled');
  expect(departureEvidence({ ...batch, judgedAt: undefined }, item, at - 30_000).kind).toBe('cancelled');
});

it('learns nothing from an answer that took longer than the ignore band, so a slow network is not a wrong clock (Codex review of #455)', () => {
  fakeStorage();
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NY_NOW + 12_000); // a correct phone; the header took 12 seconds
  const elapsed = vi.spyOn(performance, 'now').mockReturnValue(50_000 + 12_000);
  noteServerClock(String(NY_NOW), 50_000);
  expect(serverOffset()).toBe(0);
  // The phone was a minute fast when it asked and set its own time while waiting: the wall clock shows the 11-second
  // wait as -49 seconds, but the request's own timer still sees 11 seconds, so nothing is learned.
  vi.setSystemTime(NY_NOW - 1_000); elapsed.mockReturnValue(50_000 + 11_000);
  noteServerClock(String(NY_NOW + 10_000), 50_000);
  expect(serverOffset()).toBe(0);
  elapsed.mockReturnValue(50_000 + 3_000); // a quick answer still teaches a real 3-minute error
  noteServerClock(String(NY_NOW - 1_000 - 3 * MIN), 50_000);
  expect(serverOffset()).toBe(-3 * MIN);
  elapsed.mockRestore();
});

it('takes the later of app and phone time for refusing future stamps, but never moves a pinned clock (Codex review of #455)', async () => {
  const { latestNow } = await import('../../src/data/appClock');
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NY_NOW + 5 * MIN);
  noteServerClock(String(NY_NOW)); // phone 5 minutes fast: the app clock runs behind the phone
  expect(latestNow(NY_NOW)).toBe(NY_NOW + 5 * MIN);
  vi.stubGlobal('location', { search: '?now=2026-11-04T07:00' });
  expect(latestNow(NY_NOW - MIN)).toBe(NY_NOW - MIN);
});

it('picks up a correction another tab learned or cleared, and redraws (Codex review of #455)', async () => {
  const saved = fakeStorage();
  const handlers: ((event: { key: string | null }) => void)[] = [];
  vi.stubGlobal('addEventListener', (type: string, fn: (event: { key: string | null }) => void) => { if (type === 'storage') handlers.push(fn); });
  vi.resetModules();
  const clock = await import('../../src/data/appClock');
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NY_NOW);
  const changes = vi.fn(); clock.onServerClockChange(changes);
  expect(handlers).toHaveLength(1);
  saved.set('arriba.serverClock.v1', JSON.stringify({ offsetMs: 4 * MIN, learnedAt: NY_NOW + 4 * MIN }));
  handlers[0]!({ key: 'arriba.serverClock.v1' });
  expect(clock.serverOffset()).toBe(4 * MIN);
  expect(changes).toHaveBeenCalledTimes(1);
  handlers[0]!({ key: 'something.else' }); // other keys change nothing
  saved.clear(); handlers[0]!({ key: 'arriba.serverClock.v1' }); // the other tab's phone was fixed
  expect(clock.serverOffset()).toBe(0);
  expect(changes).toHaveBeenCalledTimes(2);
  clock.resetServerClock();
});
