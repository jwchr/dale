import { afterEach, expect, it, vi } from 'vitest';
import { CLOCK_SKEW_IGNORE_MS, LIVE_ANSWERED_AT_HEADER, serverClockOffset } from '../../src/domain/serverClock';
import { noteServerClock, onServerClockChange, renderedServerNow, resetServerClock, serverOffset } from '../../src/data/appClock';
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
  const shown = renderedServerNow(Date.now());
  expect(shown).toBe(NY_NOW - 3 * MIN);
  expect(noteServerClock(String(NY_NOW), shown)).toBe(NY_NOW);
  expect(serverOffset()).toBe(3 * MIN);
  expect(changes).toHaveBeenCalledTimes(1);
  expect(renderedServerNow(Date.now())).toBe(NY_NOW);
  expect(noteServerClock(null, NY_NOW)).toBe(NY_NOW); // no header: keep what was learned
  expect(serverOffset()).toBe(3 * MIN);
  expect(changes).toHaveBeenCalledTimes(1);
});

it('never moves a pinned demo or test clock', () => {
  vi.useFakeTimers(); vi.setSystemTime(NY_NOW - 3 * MIN);
  vi.stubGlobal('location', { search: '?now=2026-11-04T07:50' });
  expect(noteServerClock(String(NY_NOW), NY_NOW - 3 * MIN)).toBe(NY_NOW - 3 * MIN);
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
  const live = await loadNyLive(ds, rows, NY_API, () => renderedServerNow(Date.now()), new AbortController().signal, async url => answer(url));
  expect(live.failedTrips.size).toBe(0);
  expect(nyLiveEvidence(live, rows[0]!, renderedServerNow(Date.now()))).toMatchObject({ kind: 'live', boarding: { at: nyAt(44) } });
});
