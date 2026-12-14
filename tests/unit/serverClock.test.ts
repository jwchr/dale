import { afterEach, expect, it, vi } from 'vitest';
import { CLOCK_SKEW_IGNORE_MS, LIVE_ANSWERED_AT_HEADER, serverClockOffset } from '../../src/domain/serverClock';
import { clockSample, firstConfirmedOffset, liveNow, noteServerClock, noteWallClock, onServerClockChange, reloadServerClock, resetServerClock, serverNow, serverOffset, serverOffsetConfirmed } from '../../src/data/appClock';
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
  expect(serverOffsetConfirmed()).toBe(false);
  noteServerClock(String(NY_NOW));
  expect(serverOffsetConfirmed()).toBe(true); // a live answer on this page
  reloadServerClock();
  expect(serverOffset()).toBe(-5 * MIN);
  expect(serverOffsetConfirmed()).toBe(false); // saved from an earlier visit: a guess until the Worker answers (Neon review of #455)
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

it('learns only from an answer both clocks saw come back within the ignore band (Codex reviews of #455)', () => {
  fakeStorage();
  vi.useFakeTimers({ toFake: ['Date'] });
  const mono = vi.spyOn(performance, 'now');
  const ask = (wall: number) => { mono.mockReturnValue(50_000); vi.setSystemTime(wall); return clockSample(); };
  // A correct phone whose header took 12 seconds: a slow network, not a wrong clock.
  const slow = ask(NY_NOW); vi.setSystemTime(NY_NOW + 12_000); mono.mockReturnValue(62_000);
  noteServerClock(String(NY_NOW), slow);
  expect(serverOffset()).toBe(0);
  // The phone was a minute fast and set its own time while waiting: the wall clock shows the wait as -49 seconds.
  const fixedMidway = ask(NY_NOW + 60_000); vi.setSystemTime(NY_NOW + 11_000); mono.mockReturnValue(61_000);
  noteServerClock(String(NY_NOW + 10_000), fixedMidway);
  expect(serverOffset()).toBe(0);
  // Safari slept 30 seconds mid-request: performance.now() counts 3 seconds, the wall clock 30, so nothing is learned.
  const slept = ask(NY_NOW); vi.setSystemTime(NY_NOW + 30_000); mono.mockReturnValue(53_000);
  noteServerClock(String(NY_NOW), slept);
  expect(serverOffset()).toBe(0);
  // A quick answer on both clocks still teaches a real 3-minute error.
  const quick = ask(NY_NOW); vi.setSystemTime(NY_NOW + 3_000); mono.mockReturnValue(53_000);
  noteServerClock(String(NY_NOW + 2_000 - 3 * MIN), quick);
  expect(serverOffset()).toBe(-3 * MIN - 1_000);
  mono.mockRestore();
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

it('a clock set back that this tab has not seen yet never overwrites the correction another tab just saved (CodeRabbit review of #455)', async () => {
  const saved = fakeStorage();
  const handlers: ((event: { key: string | null }) => void)[] = [];
  vi.stubGlobal('addEventListener', (type: string, fn: (event: { key: string | null }) => void) => { if (type === 'storage') handlers.push(fn); });
  vi.resetModules();
  const clock = await import('../../src/data/appClock');
  let wall = 1_765_600_000_000, mono = 1_000;
  vi.spyOn(Date, 'now').mockImplementation(() => wall);
  vi.spyOn(performance, 'now').mockImplementation(() => mono);
  try {
    clock.noteWallClock();
    clock.noteServerClock(String(wall - 5 * MIN)); // this tab learned the phone runs 5 minutes fast
    expect(clock.serverOffset()).toBe(-5 * MIN);
    const changes = vi.fn(); clock.onServerClockChange(changes);
    wall += 1_000 - 4 * MIN; mono += 1_000; // the rider sets the clock back 4 minutes; this tab has not ticked yet
    const right = JSON.stringify({ offsetMs: -2 * MIN, learnedAt: wall - 2 * MIN });
    saved.set('arriba.serverClock.v1', right); // the other tab already asked the Worker: now 2 minutes fast
    handlers[0]!({ key: 'arriba.serverClock.v1' });
    expect(saved.get('arriba.serverClock.v1')).toBe(right); // kept, not replaced by this tab's guess of 1 minute fast
    expect(clock.serverOffset()).toBe(-2 * MIN);
    expect(changes).toHaveBeenCalledTimes(1); // screens still hear it once
    clock.noteWallClock(); // the next tick does not count the same jump again
    expect(clock.serverOffset()).toBe(-2 * MIN);
    expect(changes).toHaveBeenCalledTimes(1);
  } finally { vi.restoreAllMocks(); clock.resetServerClock(); }
});

it('a phone clock set back before Dale hears from its Worker still tells listeners (Codex review of #455)', () => {
  let wall = 1_765_600_000_000, mono = 1_000, heard = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => wall);
  vi.spyOn(performance, 'now').mockImplementation(() => mono);
  const off = onServerClockChange(() => { heard += 1; });
  try {
    noteWallClock();
    wall += 60_000; mono += 60_000; noteWallClock(); // time passes normally
    expect(heard).toBe(0);
    wall += 5_000; mono += 10_000; noteWallClock(); // a small network-time nudge
    expect(heard).toBe(0);
    wall -= 5 * MIN; mono += 1_000; noteWallClock(); // the rider sets the clock back 5 minutes
    expect(heard).toBe(1);
  } finally { off(); vi.restoreAllMocks(); }
});

it('keeps the first confirmed correction when the phone clock is set back before any listener hears it (Neon review of #463)', () => {
  let wall = 1_765_600_000_000, mono = 1_000;
  vi.spyOn(Date, 'now').mockImplementation(() => wall);
  vi.spyOn(performance, 'now').mockImplementation(() => mono);
  const seen: (number | undefined)[] = [];
  const off = onServerClockChange(() => { seen.push(firstConfirmedOffset()); });
  try {
    expect(firstConfirmedOffset()).toBeUndefined(); // nothing confirmed yet
    noteWallClock();
    noteServerClock(String(wall - 5 * MIN)); // a live answer: the phone is 5 minutes fast
    expect(firstConfirmedOffset()).toBe(-5 * MIN);
    wall -= 5 * MIN; mono += 1_000; noteWallClock(); // the rider sets the clock right
    expect(serverOffset()).toBe(0); // the correction moved before the listener ran
    expect(seen.at(-1)).toBe(-5 * MIN); // but the listener still reads the first confirmed one
  } finally { off(); vi.restoreAllMocks(); resetServerClock(); }
});

it('when the phone fixes its own clock, Dale drops the part of its correction the fix already covers (Greptile review of #455)', () => {
  let wall = 1_765_600_000_000, mono = 1_000;
  const saved = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => { saved.set(k, v); }, removeItem: (k: string) => { saved.delete(k); } });
  vi.spyOn(Date, 'now').mockImplementation(() => wall);
  vi.spyOn(performance, 'now').mockImplementation(() => mono);
  try {
    noteWallClock();
    noteServerClock(String(wall - 5 * MIN)); // the phone runs 5 minutes fast
    expect(serverOffset()).toBe(-5 * MIN);
    const before = serverNow(Date.now());
    wall += 1_000 - 5 * MIN; mono += 1_000; noteWallClock(); // a second later the phone sets itself right
    expect(serverOffset()).toBe(0);
    expect(serverNow(Date.now())).toBe(before + 1_000); // the app clock keeps going, no jump back
    expect(localStorage.getItem('arriba.serverClock.v1')).toBeNull();

    noteServerClock(String(wall + 3 * MIN)); // later: the phone runs 3 minutes slow
    expect(serverOffset()).toBe(3 * MIN);
    wall += 1_000 - 2 * MIN; mono += 1_000; noteWallClock(); // and the rider sets it back 2 more
    expect(serverOffset()).toBe(5 * MIN);
    expect(JSON.parse(localStorage.getItem('arriba.serverClock.v1') ?? '{}').offsetMs).toBe(5 * MIN);

    noteServerClock(String(wall - 5 * MIN)); // later still: 5 minutes fast again
    wall += 1_000 - 7 * MIN; mono += 1_000; noteWallClock(); // set back too far, now 2 minutes slow
    expect(serverOffset()).toBe(2 * MIN);
  } finally { vi.restoreAllMocks(); }
});

it('a clock set back is counted once when a Worker answer arrives before the next tick (Codex review of #455)', () => {
  let wall = 1_765_600_000_000, mono = 1_000;
  vi.spyOn(Date, 'now').mockImplementation(() => wall);
  vi.spyOn(performance, 'now').mockImplementation(() => mono);
  try {
    noteWallClock();
    const right = wall + 1_000;
    wall -= 5 * MIN - 1_000; mono += 1_000; // the rider sets a correct phone back 5 minutes
    noteServerClock(String(right)); // an answer lands before the tick and learns the phone is 5 minutes slow
    expect(serverOffset()).toBe(5 * MIN);
    noteWallClock(); // the tick sees the jump the correction already holds
    expect(serverOffset()).toBe(5 * MIN);
    expect(serverNow(Date.now())).toBe(right);
  } finally { vi.restoreAllMocks(); }
});

it('screens hear a clock set back only once the Worker answer that arrives with it is learned (CodeRabbit review of #455)', () => {
  let wall = 1_765_600_000_000, mono = 1_000;
  const seen: number[] = [];
  vi.spyOn(Date, 'now').mockImplementation(() => wall);
  vi.spyOn(performance, 'now').mockImplementation(() => mono);
  const off = onServerClockChange(() => { seen.push(serverNow(Date.now())); });
  try {
    noteWallClock();
    const right = wall + 1_000;
    wall -= 5 * MIN - 1_000; mono += 1_000; // the rider sets a correct phone back 5 minutes
    noteServerClock(String(right)); // an answer lands before the tick
    expect(seen).toEqual([right]); // heard once, already on the right time, never on the 5-minute-early one
    seen.length = 0;
    wall -= 5 * MIN; mono += 1_000; // set back again, but this answer took too long to teach anything
    noteServerClock(String(wall + 10 * MIN), { mono: mono - 20_000, wall: wall - 20_000 });
    expect(seen).toHaveLength(1); // the jump is still heard
  } finally { off(); vi.restoreAllMocks(); }
});

it('screens hear it when a week-old correction is dropped while the page stays open (Codex review of #455)', async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NY_NOW + 5 * MIN);
  noteServerClock(String(NY_NOW));
  const heard = vi.fn(); onServerClockChange(heard);
  vi.setSystemTime(NY_NOW + 8 * 86_400_000);
  expect(serverOffset()).toBe(0);
  await Promise.resolve();
  expect(heard).toHaveBeenCalledTimes(1);
});

it('a forward jump never touches the correction, since sleep looks the same; the next answer relearns it (Codex review of #455)', () => {
  let wall = 1_765_600_000_000, mono = 1_000, heard = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => wall);
  vi.spyOn(performance, 'now').mockImplementation(() => mono);
  const off = onServerClockChange(() => { heard += 1; });
  try {
    noteWallClock();
    noteServerClock(String(wall + 5 * MIN)); // the phone runs 5 minutes slow
    expect(serverOffset()).toBe(5 * MIN);
    heard = 0;
    wall += 5 * MIN; mono += 1_000; noteWallClock(); // slept exactly as long as the offset: not a fix
    expect(serverOffset()).toBe(5 * MIN);
    expect(heard).toBe(0);
    noteServerClock(String(wall + 5 * MIN)); // still slow, and the answer agrees
    expect(serverOffset()).toBe(5 * MIN);
    wall += 5 * MIN; mono += 1_000; noteWallClock(); // this time the phone really set itself right
    expect(serverOffset()).toBe(5 * MIN);
    noteServerClock(String(wall)); // the next answer relearns it
    expect(serverOffset()).toBe(0);
  } finally { off(); vi.restoreAllMocks(); }
});

it('a clock set back within the ignore band is still heard when an answer lands before the tick (Codex review of #455)', () => {
  let wall = 1_765_600_000_000, mono = 1_000, heard = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => wall);
  vi.spyOn(performance, 'now').mockImplementation(() => mono);
  const off = onServerClockChange(() => { heard += 1; });
  try {
    noteWallClock();
    noteServerClock(String(wall - 9_000)); // 9 seconds fast: inside the band, no correction
    expect(serverOffset()).toBe(0);
    const right = wall - 9_000 + 1_000; // the right time a second later
    wall = right - 9_000; mono += 1_000; // the phone jumps to 9 seconds slow, 18 seconds back
    noteServerClock(String(right)); // still inside the band, so the correction stays 0
    expect(serverOffset()).toBe(0);
    expect(heard).toBe(1); // but the rollback was heard
  } finally { off(); vi.restoreAllMocks(); }
});
