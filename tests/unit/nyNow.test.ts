import { CORRIDOR_LINES } from '../../src/domain/corridor';
import { describe, expect, it, vi } from 'vitest';
import { strings } from '../../src/ui/i18n';
import { loadNyLive, loadNyLiveStops, loadNyRoads, loadNyRoadTimes, nyLiveEvidence, nyNowRuns, NY_ROADS_KEY, saveNyHome } from '../../src/data/nyNow';
import type { DepartureEvidence, DepartureReport, DepartureRequest } from '../../src/domain/liveDepartures';
import { fastestNyNow, nyNowCandidates, nyNowDepartures, nyNowDepartureKey, nyNowFirstStops, nyNowLiveBatches, nyNowOptions, nyNowServerStops, nyNowWallTime,
  nyNowWindow, withinRoadMiles, ROAD_PHONE_TIMEOUT, ROAD_WORKER_DEADLINE, type NyNowDeparture, type NyNowMode, type NyNowWindow } from '../../src/domain/nyNow';
import { NY_API, NY_DATE, NY_MIN, NY_NOW, NY_ORIGIN, NY_ZONE, nyAt, nyDataset, nyPacket, nyTrip, prediction, roadStop, roadTime } from '../helpers/nyNow';

const nowWindow = nyNowWindow('now', NY_NOW)!;
const lines = new Set(['165', '164']);
const withTrips = (...trips: ReturnType<typeof nyTrip>[]) => nyDataset(2, trips);
function departures(ds: ReturnType<typeof nyDataset>, window = nowWindow) {
  return nyNowDepartures(ds, nyNowCandidates(ds, NY_ORIGIN).stops.map(stop => stop.id), window, lines);
}
const named = (rows: readonly NyNowDeparture[]) => rows.map(row => row.dep.tripId);
const roads = withinRoadMiles([roadTime('stop-0', 1), roadTime('stop-1', 7)]);
const memory = () => {
  const data = new Map<string, string>();
  return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => data.set(key, value) };
};
const roadAnswer = (ids: string[], askedAt = NY_NOW) => Response.json({ askedAt, source: 'FOSSGIS OSRM', stops: ids.map(id => roadTime(id)) });
const jsonQueries = (url: URL | RequestInfo): DepartureRequest[] => JSON.parse(new URL(String(url)).searchParams.get('q')!);
const goodRoads = (_: URL | RequestInfo, init?: RequestInit) => roadAnswer(JSON.parse(String(init?.body)).stops.map((stop: { id: string }) => stop.id));
const signal = () => new AbortController().signal;

it('only routes pickup calls before Port Authority on a served corridor pattern, within the prefilter', () => {
  const ds = nyDataset(6, [nyTrip('t', [5, 6, 7, 8, 9, 20, 21])]);
  const pattern = ds.patterns[0]!;
  pattern.noPickup = [1];
  [pattern.stopIds[5], pattern.stopIds[6]] = [pattern.stopIds[6]!, pattern.stopIds[5]!];
  for (const [index, meters] of [[3, 4827], [4, 4829]]) ds.stops[index!]!.lat = NY_ORIGIN.lat + meters! / 6371000 * 180 / Math.PI;
  ds.patterns.push({ ...pattern, id: 'unused', stopIds: ['stop-5', 'pabt'] }, { ...pattern, id: 'never', stopIds: ['stop-5', 'pabt'] });
  ds.calendars.never = { days: [false, false, false, false, false, false, false], start: '20260101', end: '20270101', added: [], removed: [] };
  ds.trips.push({ ...nyTrip('inactive', [8, 20], 'never'), serviceId: 'never' });
  ds.routes.push({ shortName: '999', id: 'out', longName: 'Outside' });
  ds.patterns.push({ ...pattern, id: 'off-corridor', routeId: 'out', stopIds: ['stop-5', 'pabt'] });
  ds.trips.push(nyTrip('out', [10, 20], 'off-corridor'));
  expect(nyNowCandidates(ds, NY_ORIGIN)).toMatchObject({ stops: [{ id: 'stop-0' }, { id: 'stop-2' }, { id: 'stop-3' }], lines: ['165'] });
});

it('routes a distant sole catchable stop under the cap, even if nearer stops exist', async () => {
  const ds = nyDataset(79, [nyTrip('t', [...Array(78).fill(1), 25, 51])]);
  const nearby = nyNowCandidates(ds, NY_ORIGIN);
  expect(nearby.stops).toHaveLength(79);
  const mocked = vi.fn(async (url, init) => goodRoads(url, init));
  const road = await loadNyRoads({ api: NY_API, origin: NY_ORIGIN, stops: nearby.stops, home: false, store: undefined, signal: signal(), now: NY_NOW }, mocked);
  expect(mocked.mock.calls.map(([, init]) => JSON.parse(init.body).stops.length)).toEqual([40, 39]);
  expect(nyNowOptions(departures(ds), nowWindow, withinRoadMiles(road.answer!.stops)).map(row => row.stopId)).toEqual(['stop-78']);
});

it('sends walk only when the walks are not wanted', async () => {
  const bodies: Record<string, unknown>[] = [], ask = { api: NY_API, origin: NY_ORIGIN, stops: [roadStop(1)], store: undefined, signal: signal(), now: NY_NOW };
  const answer: typeof fetch = async (url, init) => { bodies.push(JSON.parse(String(init?.body))); return goodRoads(url, init); };
  await loadNyRoads({ ...ask, home: false }, answer);
  await loadNyRoads({ ...ask, home: false, walk: false }, answer);
  expect(bodies.map(body => 'walk' in body ? body.walk : 'none')).toEqual(['none', false]);
  // @ts-expect-error A Home copy without walks would be shown for up to 30 days, so the type refuses it.
  void (() => loadNyRoads({ ...ask, home: true, walk: false }));
  // @ts-expect-error Get me to New York always wants the walks.
  void (() => loadNyRoadTimes({ ...ask, stops: [], home: false, walk: false }, () => undefined));
});

it('without the road map asks about 80 stops, with the three nearest of every line, both batches nearest first', async () => {
  const ds = nyDataset(98, [nyTrip('local', [...Array(98).fill(15), 75]), nyTrip('express', [25, 26, 27, 28, 72], 'express')]);
  ds.patterns[1]!.stopIds = ['stop-90', 'stop-91', 'stop-92', 'stop-93', 'pabt'];
  const nearby = nyNowCandidates(ds, NY_ORIGIN);
  expect(nearby.lines).toEqual(['164', '165']);
  expect(nearby.stops).toHaveLength(98);
  const asked = nyNowServerStops(nearby.stops);
  expect(asked.map(s => s.id).slice(76)).toEqual(['stop-76', 'stop-90', 'stop-91', 'stop-92']);
  const batches: string[][] = [];
  const result = await loadNyRoads({ api: NY_API, origin: NY_ORIGIN, stops: asked, home: false, store: undefined, signal: signal(), now: NY_NOW },
    async (_, init) => {
      const body = JSON.parse(String(init?.body));
      batches.push(body.stops.map((stop: { id: string }) => stop.id));
      expect(body.stops[0]).not.toHaveProperty('distanceM');
      return roadAnswer(batches.at(-1)!);
    });
  expect(batches.map(batch => batch.length)).toEqual([40, 40]);
  expect(batches.flat()).toEqual(asked.map(stop => stop.id));
  expect(result.answer?.stops).toHaveLength(80);
});

it('keeps the 80-stop road limit when all corridor lines have separate nearby stops', () => {
  const ds = nyDataset(CORRIDOR_LINES.length * 3);
  ds.routes = CORRIDOR_LINES.map(shortName => ({ id: shortName, shortName, longName: 'Synthetic route' }));
  ds.patterns = ds.routes.map(({ id }, index) => ({
    id, routeId: id, directionId: 0, headsign: 'NEW YORK',
    stopIds: ['stop-' + (index * 3), 'stop-' + (index * 3 + 1), 'stop-' + (index * 3 + 2), 'pabt'],
  }));
  ds.trips = ds.patterns.map(({ id }) => nyTrip(id, [25, 26, 27, 50], id));
  const asked = nyNowServerStops(nyNowCandidates(ds, NY_ORIGIN).stops);
  expect(asked).toHaveLength(80);
  expect(CORRIDOR_LINES.every((_, i) => asked.some(stop => stop.id === 'stop-' + (i * 3)))).toBe(true);
});

describe('a bus with more stops than one live check covers', () => {
  // Twelve stops along the line; the drive is shortest to stop-6, so leaving latest means boarding around there.
  const ds = nyDataset(12, [nyTrip('t', [...Array.from({ length: 12 }, (_, i) => 30 + i), 75])]);
  const times = withinRoadMiles(Array.from({ length: 12 }, (_, i) => roadTime('stop-' + i, 3 + 3 * Math.abs(i - 6))));
  const all = departures(ds), first = nyNowFirstStops(all, times);
  const stops = (rows: readonly NyNowDeparture[]) => rows.map(row => row.stopId);
  const check = async (report: (q: DepartureRequest) => Partial<DepartureReport>, schedule = ds) => {
    const asked: number[][] = [], all = departures(schedule), first = nyNowFirstStops(all, times);
    const run = await loadNyLiveStops(schedule, { first, all, window: nowWindow, roads: times }, NY_API, () => NY_NOW, signal(), async url => {
      asked.push(jsonQueries(url).map(q => q.stopIndex).sort((a, b) => a - b));
      return Response.json(nyPacket(schedule, jsonQueries(url), report));
    });
    const pick = (rows: readonly NyNowDeparture[]) => stops(nyNowOptions(rows, nowWindow, times, row => nyLiveEvidence(run, row, NY_NOW), run.failedTrips));
    return { asked, offered: pick(all.filter(row => run.asked.has(nyNowDepartureKey(row)))) };
  };
  const updatedAt = nyAt(-2/3), passed = (q: DepartureRequest) => ({ updatedAt, departure: prediction(nyAt(-1), q.stopIndex) });

  it('asks about its best stops and its last one', () => {
    expect(all).toHaveLength(12);
    expect(stops(first)).toEqual(['stop-6', 'stop-7', 'stop-5', 'stop-8', 'stop-9', 'stop-11']);
    expect(stops(nyNowFirstStops(all, new Map([['stop-2', times.get('stop-2')!]])))).toEqual(['stop-2']);
  });
  it.each([[[], 'stop-6'], [[6], 'stop-7'], [[6, 7, 5], 'stop-8']] as const)('needs no second check when it skips %j', async (skipped, best) => {
    expect(await check(q => skipped.includes(q.stopIndex as never) ? { updatedAt, boardingSkipped: true } : {})).toEqual({ asked: [[5, 6, 7, 8, 9, 11]], offered: [best] });
  });
  it('asks at once about the others when it has passed all the best ones, and offers the better of what is left', async () => {
    const report = (q: DepartureRequest) => q.stopIndex < 10 ? passed(q) : { updatedAt, departure: prediction(nyAt(30 + q.stopIndex), q.stopIndex) };
    expect(await check(report)).toEqual({ asked: [[5, 6, 7, 8, 9, 11], [0, 1, 2, 3, 4, 10]], offered: ['stop-10'] });
  });
  it('asks about the others when it skips all the ones asked about', async () => {
    expect((await check(q => q.stopIndex >= 5 && q.stopIndex !== 10 ? { updatedAt, boardingSkipped: true } : {})).offered).toEqual(['stop-10']);
  });
  it('asks about the others when the rider would be too late for all the ones asked about', async () => {
    // The drive to stop-10 takes 15 minutes, plus 2 to park and walk.
    const report = (q: DepartureRequest) => ({ updatedAt, departure: prediction(nyAt(q.stopIndex === 10 ? 21 : 2 + q.stopIndex / 10), q.stopIndex) });
    expect(await check(report)).toEqual({ asked: [[5, 6, 7, 8, 9, 11], [0, 1, 2, 3, 4, 10]], offered: ['stop-10'] });
  });
  it('asks about the others of a late bus that has no estimate at its last stop', async () => {
    const report = (q: DepartureRequest) => q.stopIndex === 11 ? { updatedAt } : q.stopIndex < 10 ? passed(q) : { updatedAt, departure: prediction(nyAt(25), 10) };
    const late = nyDataset(12, [nyTrip('t', [...Array.from({ length: 12 }, (_, i) => i - 20), 40])]);
    expect(await check(report, late)).toEqual({ asked: [[5, 6, 7, 8, 9, 11], [0, 1, 2, 3, 4, 10]], offered: ['stop-10'] });
  });
  it.each([['has passed its last stop', passed], ['is cancelled', () => ({ updatedAt, cancelledAt: updatedAt })]])('asks nothing more when it %s', async (_, report) => {
    expect(await check(report)).toEqual({ asked: [[5, 6, 7, 8, 9, 11]], offered: [] });
  });
});

it('includes a morning-only stop in a late-night Home routing run and reuses the complete copy', async () => {
  const ds = withTrips(nyTrip('morning', [40, 75], 'express'));
  const nearby = nyNowCandidates(ds, NY_ORIGIN);
  expect(nearby.stops.map(s => s.id)).toEqual(['stop-0']);
  const late = Date.parse('2026-12-04T04:00:00Z'), store = memory();
  const mocked = vi.fn(async (url, init) => goodRoads(url, init));
  const config = { api: NY_API, origin: NY_ORIGIN, stops: nearby.stops, home: true, store, signal: signal(), now: late };
  await loadNyRoads(config, mocked);
  const road = await loadNyRoads({ ...config, now: NY_NOW }, mocked);
  expect(road.state).toBe('saved');
  expect(mocked).toHaveBeenCalledTimes(1);
  const leave = nyNowWindow('leave', late, nyNowWallTime('07:30', late, NY_ZONE))!;
  expect(named(nyNowOptions(departures(ds, leave), leave, withinRoadMiles(road.answer!.stops)))).toEqual(['morning']);
});

it.each([429, 400, 'offline', 'timeout'])('stops on the first road failure (%s), with no later batch or partial Home save', async failure => {
  const store = memory(), stops = Array.from({ length: 80 }, (_, i) => roadStop(i));
  const input = { api: NY_API, origin: NY_ORIGIN, stops, home: true, store, signal: signal(), now: NY_NOW };
  const fail = async () => {
    if (typeof failure === 'number') return new Response(null, { status: failure });
    throw failure === 'timeout' ? new DOMException('Timed out', 'TimeoutError') : new TypeError('Offline');
  };
  const firstFails = vi.fn(fail);
  expect(await loadNyRoads(input, firstFails)).toEqual({ state: 'unavailable' });
  expect(firstFails).toHaveBeenCalledTimes(1);
  const secondFails = vi.fn<typeof fetch>(fail).mockImplementationOnce(async (url, init) => goodRoads(url, init));
  const partial = await loadNyRoads(input, secondFails);
  expect(partial.state).toBe('partial');
  expect(partial.answer?.stops).toHaveLength(40);
  expect(secondFails).toHaveBeenCalledTimes(2);
  expect(store.getItem(NY_ROADS_KEY)).toBeNull();
});

it('uses the expired road copy only at Home and only for matched stop ids and coordinates', async () => {
  const store = memory(), stops = [roadStop(0)];
  const input = { api: NY_API, origin: NY_ORIGIN, stops, home: true, store, signal: signal(), now: NY_NOW };
  await loadNyRoads(input, async () => roadAnswer(['stop-0']));
  const later = { ...input, now: NY_NOW + 31 * 86400_000 };
  const fail = vi.fn(async () => new Response(null, { status: 503 }));
  expect(await loadNyRoads(later, fail)).toMatchObject({ state: 'saved', outage: true, answer: { askedAt: NY_NOW } });
  expect(await loadNyRoads({ ...later, home: false }, fail)).toEqual({ state: 'unavailable' });
  expect(await loadNyRoads({ ...later, origin: { ...NY_ORIGIN, lon: NY_ORIGIN.lon + .00001 } }, fail)).toEqual({ state: 'unavailable' });
  expect(await loadNyRoads({ ...later, stops: [roadStop(1)] }, fail)).toEqual({ state: 'unavailable' });
});

it('a different GPS fix invalidates an in-flight road request and never reuses those times', async () => {
  const runs = nyNowRuns(), accept = vi.fn();
  let finish: (response: Response) => void = () => { throw new Error('Missing request'); };
  let oldSignal: AbortSignal | undefined;
  const input = { api: NY_API, origin: NY_ORIGIN, stops: [roadStop(0)], home: false, store: undefined, now: NY_NOW };
  const old = runs.run(signal => loadNyRoads({ ...input, signal }, async (_, init) => {
    oldSignal = init?.signal ?? undefined;
    return new Promise(resolve => { finish = resolve; });
  }), accept);
  runs.cancel();
  await runs.run(signal => loadNyRoads({ ...input, origin: { lat: NY_ORIGIN.lat + .00001, lon: NY_ORIGIN.lon }, signal },
    async () => roadAnswer(['stop-0'], NY_NOW + 1)), accept);
  finish(roadAnswer(['stop-0']));
  await old;
  expect(oldSignal?.aborted).toBe(true);
  expect(accept).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ answer: expect.objectContaining({ askedAt: NY_NOW + 1 }) }));
});

it('keeps the exact two-minute park-and-walk margin and tests catchability at equality', () => {
  const ds = withTrips(nyTrip('too-late-to-leave', [2, 20], 'express'), nyTrip('exact', [3, 40], 'express'));
  const options = nyNowOptions(departures(ds), nowWindow, roads);
  expect(named(options)).toEqual(['exact']);
  expect(options[0]).toMatchObject({ leaveBy: NY_NOW, total: 40 * NY_MIN });
});

it('cuts on exact road meters before rounding display miles', () => {
  const ds = withTrips(nyTrip('same-bus', [15, 20, 50]));
  const roadMap = withinRoadMiles([roadTime('stop-0', 1, 4800), roadTime('stop-1', 1, 4890)]);
  expect(roadTime('stop-1', 1, 4890).driveMiles).toBe(3);
  expect(nyNowOptions(departures(ds), nowWindow, roadMap).map(option => option.stopId)).toEqual(['stop-0']);
  expect([...withinRoadMiles([roadTime('stop-0', 1, 4828), roadTime('stop-1', 1, 4828.01)]).keys()]).toEqual(['stop-0']);
});

it('ranks all three modes and keeps the latest-leave stop with a stable stop-id tie', () => {
  const ds = withTrips(nyTrip('first-arrival', [17, 21, 45]), nyTrip('first-leave', [12, 65], 'express'), nyTrip('latest-arrival', [39, 78], 'express'));
  const cases = [
    ['now', undefined, ['first-arrival', 'first-leave', 'latest-arrival']],
    ['leave', nyAt(5), ['first-leave', 'first-arrival', 'latest-arrival']],
    ['arrive', nyAt(80), ['latest-arrival', 'first-leave', 'first-arrival']],
  ] as const;
  for (const [mode, at, expected] of cases) {
    const window = nyNowWindow(mode, NY_NOW, at)!;
    const options = nyNowOptions(departures(ds, window), window, roads);
    expect(named(options)).toEqual(expected);
    expect(options.find(o => o.dep.tripId === 'first-arrival')).toMatchObject({ stopId: 'stop-0', leaveBy: nyAt(14), total: 31 * NY_MIN });
  }
  const tie = withinRoadMiles([roadTime('stop-1', 5), roadTime('stop-0', 1)]);
  expect(nyNowOptions(departures(ds).reverse(), nowWindow, tie)[0]?.stopId).toBe('stop-0');
  const later = withinRoadMiles([roadTime('stop-1'), roadTime('stop-0')]);
  expect(nyNowOptions(departures(ds), nowWindow, later)[0]?.stopId).toBe('stop-1');
});

it('Fastest uses total, then arrival, then instance id, with no cap and no award without Total', () => {
  const ds = withTrips(nyTrip('earliest', [7, 30], 'express'), nyTrip('z', [18, 38], 'express'), nyTrip('a', [18, 38], 'express'),
    nyTrip('later-same-total', [24, 44], 'express'), ...Array.from({ length: 16 }, (_, i) => nyTrip('extra' + i, [45 + i, 85 + i], 'express')));
  const rows = nyNowOptions(departures(ds), nowWindow, roads);
  expect(rows).toHaveLength(20);
  expect(rows[0]?.dep.tripId).toBe('earliest');
  expect(fastestNyNow(rows.reverse())).toBe('a@' + NY_DATE);
  expect(fastestNyNow(nyNowOptions(departures(ds), nowWindow))).toBeUndefined();
});

it.each(['cancelled', 'destination-skipped', 'passed', 'boarding-skipped'] as const)('applies %s at its trip or stop scope', kind => {
  const ds = withTrips(nyTrip('t', [20, 25, 55]));
  const result = nyNowOptions(departures(ds), nowWindow, roads, row => row.dep.stopIndex === 0 ? { kind } : undefined);
  expect(result.map(row => row.stopId)).toEqual(kind === 'cancelled' || kind === 'destination-skipped' ? [] : ['stop-1']);
});

it('validates mixed evidence on each stop before collapsing to one card, including the fallback', () => {
  const ds = withTrips(nyTrip('t', [30, 39, 48]), nyTrip('known', [27, 70], 'express'));
  const candidates = departures(ds);
  for (const roadMap of [roads, undefined]) {
    const destinationOnly = nyNowOptions(candidates, nowWindow, roadMap, row => row.dep.tripId === 't' ?
      { kind: 'no-prediction', arrival: prediction(nyAt(35), 2, 'arrival') } : undefined)[0]!;
    expect(destinationOnly).toMatchObject({ stopId: 'stop-0', boarding: nyAt(30), arrival: nyAt(35), liveBoarding: false, liveArrival: true });
    const earlier = nyNowOptions(candidates, nowWindow, roadMap, row => row.dep.tripId === 't' ? row.dep.stopIndex === 1
      ? { kind: 'no-prediction', arrival: prediction(nyAt(28), 2, 'arrival') }
      : { kind: 'live', boarding: prediction(nyAt(24), 0), arrival: prediction(nyAt(28), 2, 'arrival') } : undefined);
    expect(earlier[0]).toMatchObject({ stopId: 'stop-0', boarding: nyAt(24), arrival: nyAt(28) });
    const lateBoarding = (row: NyNowDeparture): DepartureEvidence | undefined => row.dep.tripId !== 't' ? undefined :
      row.dep.stopIndex === 0 ? { kind: 'live', boarding: prediction(nyAt(60), 0) } : { kind: 'boarding-skipped' };
    const result = nyNowOptions(candidates, nowWindow, roadMap, lateBoarding);
    expect(named(result)).toEqual(['known', 't']);
    // Thirty minutes late at the stop with no time for the terminal: about thirty late there (48 + 30), an estimate, never the timetable's 48.
    expect(result[1]).toMatchObject({ boarding: nyAt(60), arrival: nyAt(78), arrivalEstimated: true, liveBoarding: true, liveArrival: false });
    expect(named(nyNowOptions(candidates, nyNowWindow('arrive', NY_NOW, nyAt(100))!, roadMap, lateBoarding))).toEqual(['t', 'known']);
    // An arrive-by the timetable time would meet and the late bus will not: it is left out (it was kept, as arriving at 48).
    const at = (minute: number) => (row: NyNowDeparture): DepartureEvidence | undefined => row.dep.tripId !== 't' ? undefined :
      row.dep.stopIndex === 0 ? { kind: 'live', boarding: prediction(nyAt(minute), 0) } : { kind: 'boarding-skipped' };
    expect(nyNowOptions(candidates, nowWindow, roadMap, at(40)).find(row => row.dep.tripId === 't')).toMatchObject({ boarding: nyAt(40), arrival: nyAt(58), arrivalEstimated: true });
    expect(named(nyNowOptions(candidates, nyNowWindow('arrive', NY_NOW, nyAt(50))!, roadMap, at(40)))).toEqual([]);
    // Early or on time at the stop, the timetable's arrival stands and is not called an estimate.
    const early = nyNowOptions(candidates, nowWindow, roadMap, at(29)).find(row => row.dep.tripId === 't');
    expect(early).toMatchObject({ boarding: nyAt(29), arrival: nyAt(48), liveArrival: false });
    expect(early?.arrivalEstimated).toBeUndefined();
  }
});

it('uses boarding without roads and sorts the fallback by each mode without calculating Total', () => {
  const ds = withTrips(nyTrip('early-boarding', [8, 19, 55]), nyTrip('early-arrival', [24, 40], 'express'), nyTrip('later', [31, 66], 'express'));
  const expected = {
    now: ['early-arrival', 'early-boarding', 'later'],
    leave: ['early-boarding', 'early-arrival', 'later'],
    arrive: ['later', 'early-boarding', 'early-arrival'],
  };
  for (const mode of Object.keys(expected) as NyNowMode[]) {
    const window = nyNowWindow(mode, NY_NOW, mode === 'leave' ? nyAt(7) : nyAt(85))!;
    const options = nyNowOptions(departures(ds, window), window);
    expect(named(options)).toEqual(expected[mode]);
    expect(options.find(row => row.dep.tripId === 'early-boarding')?.stopId).toBe('stop-1');
    expect(options.every(o => o.total === undefined && o.leaveBy === undefined && o.arrival !== undefined)).toBe(true);
  }
});

it('rolls wall times to the next calendar date and uses compatible daylight-saving disambiguation', () => {
  const wall = (time: string, stamp: string) => new Date(nyNowWallTime(time, Date.parse(stamp), NY_ZONE)!).toISOString();
  expect(wall('02:45', '2026-03-08T05:30:00Z')).toBe('2026-03-08T07:45:00.000Z');
  expect(wall('01:30', '2026-11-01T04:45:00Z')).toBe('2026-11-01T05:30:00.000Z');
  expect(wall('01:30', '2026-11-01T06:10:00Z')).toBe('2026-11-02T06:30:00.000Z');
  expect(wall('08:30', '2026-03-07T16:30:00Z')).toBe('2026-03-08T12:30:00.000Z');
  const rolled = nyNowWallTime('06:45', NY_NOW, NY_ZONE);
  expect(nyNowWindow('leave', NY_NOW, rolled)?.start).toBe(Date.parse('2026-12-05T11:45:00Z'));
  expect(nyNowWindow('arrive', NY_NOW, rolled)?.end).toBe(Date.parse('2026-12-05T11:45:00Z'));
});

it('finds a 12:30 am ride from 11 pm, including previous-service-day calls at two distinct stops', () => {
  const late = Date.parse('2026-12-05T04:00:00Z');
  const ds = withTrips(nyTrip('overnight', [16 * 60 + 58, 17 * 60 + 30, 18 * 60 + 10]));
  const window = nyNowWindow('now', late)!;
  const candidates = departures(ds, window);
  expect(candidates.map(c => [c.dep.serviceDate, c.dep.stopIndex])).toEqual([[NY_DATE, 0], [NY_DATE, 1]]);
  const options = nyNowOptions(candidates, window, roads);
  expect(options).toHaveLength(1);
  expect(options[0]).toMatchObject({ stopId: 'stop-1', boarding: Date.parse('2026-12-05T05:30:00Z') });
});

it('includes the previous calendar date in the two-hour lookback only with catchable live boarding', () => {
  const now = Date.parse('2026-12-05T05:05:00Z');
  const ds = withTrips(...['late', 'only-scheduled', 'too-soon'].map(id => nyTrip(id, [16 * 60 + 55, 17 * 60 + 45], 'express')));
  const window = nyNowWindow('now', now)!;
  const rows = departures(ds, window);
  expect(new Set(named(rows))).toEqual(new Set(['late', 'only-scheduled', 'too-soon']));
  const rowsWithEvidence = nyNowOptions(rows, window, roads, row => row.dep.tripId === 'only-scheduled' ? undefined : ({
    kind: 'live', boarding: prediction(now + (row.dep.tripId === 'late' ? 10 : 2) * NY_MIN, 0),
  }));
  expect(named(rowsWithEvidence)).toEqual(['late']);
  expect(rowsWithEvidence[0]?.boarding).toBe(Date.parse('2026-12-05T05:15:00Z'));
});

it('requests no lookback for Leave at 3 hours ahead or live feed for a future service date', async () => {
  const ds = withTrips(nyTrip('early', [120, 160], 'express'), nyTrip('future', [190, 240], 'express'));
  const earlyWindow = nyNowWindow('leave', NY_NOW, nyAt(180))!;
  const request = vi.fn(async url => {
    const queries = jsonQueries(url);
    expect(queries).toHaveLength(1);
    expect(queries[0]?.tripId).toBe('future');
    return Response.json(nyPacket(ds, queries));
  });
  await loadNyLive(ds, departures(ds, earlyWindow), NY_API, () => NY_NOW, signal(), request);
  expect(request).toHaveBeenCalledTimes(1);
  const tomorrow = nyNowWindow('leave', NY_NOW, nyAt(24 * 60 + 180))!;
  expect(departures(ds, tomorrow)).toHaveLength(1);
  await loadNyLive(ds, departures(ds, tomorrow), NY_API, () => NY_NOW, signal(), request);
  expect(request).toHaveBeenCalledTimes(1);
});

it('asks live for a next-day bus leaving within 4 hours: after midnight, and on the spring-forward eve', async () => {
  const asked = async (ds: ReturnType<typeof withTrips>, at: number, window = nyNowWindow('now', at)!) => {
    expect(departures(ds, window).length).toBeGreaterThan(0);
    const request = vi.fn(async (url: URL | RequestInfo) => Response.json(nyPacket(ds, jsonQueries(url))));
    await loadNyLive(ds, departures(ds, window), NY_API, () => at, signal(), request);
    return request.mock.calls.flatMap(([url]) => jsonQueries(url)).map(q => q.tripId + '@' + q.serviceDate);
  };
  // 00:30 next service day, asked at 11:00 pm (16 hours after the 7:00 am test clock).
  const late = withTrips(nyTrip('late', [-390, -380]));
  expect(await asked(late, nyAt(16 * 60))).toContain('late@20261205');
  // Spring-forward day 2027-03-14: its 00:30 trip leaves at 11:30 pm EST on 2027-03-13 (noon-minus-12h rule).
  expect(await asked(late, Date.parse('2027-03-14T04:00:00Z'))).toContain('late@20270314');
  // A next-day bus more than 4 hours away stays scheduled: Leave at midnight, asked at 7:00 pm.
  expect(await asked(late, nyAt(12 * 60), nyNowWindow('leave', nyAt(12 * 60), nyAt(17 * 60))!)).toEqual([]);
});

it('packs 50 per live batch without splitting ordinary trips and merges a later cancellation and new boarding time', async () => {
  const ds = withTrips(...Array.from({ length: 28 }, (_, i) => nyTrip('row-' + i, [40 + i, 48 + i, 90 + i])));
  const rows = departures(ds);
  const batches: DepartureRequest[][] = [];
  const live = await loadNyLive(ds, rows, NY_API, () => NY_NOW, signal(), async url => {
    const queries = jsonQueries(url);
    batches.push(queries);
    return Response.json(nyPacket(ds, queries, q => q.tripId === 'row-25' && q.stopIndex === 0 ? { updatedAt: nyAt(-2/3), cancelledAt: nyAt(-2/3) }
      : q.tripId === 'row-26' && q.stopIndex === 1 ? { updatedAt: nyAt(-2/3), departure: prediction(nyAt(77), 1) } : {}));
  });
  expect(batches.map(batch => batch.length)).toEqual([50, 6]);
  expect(batches.flat()).toHaveLength(rows.length);
  for (const q of batches.flat()) expect(batches.filter(batch => batch.some(row => row.tripId === q.tripId))).toHaveLength(1);
  const result = nyNowOptions(rows, nowWindow, roads, row => nyLiveEvidence(live, row, NY_NOW), live.failedTrips);
  expect(named(result)).not.toContain('row-25');
  expect(result.find(row => row.dep.tripId === 'row-26')).toMatchObject({ stopId: 'stop-1', boarding: nyAt(77), liveBoarding: true });
});

it.each(['cancelled', 'destination-skipped', 'passed', 'live'] as const)('merges a trip spanning >50 queries (%s), with or without a failed sibling batch', async kind => {
  const ds = nyDataset(53, [nyTrip('long', [...Array(53).fill(25), 75]), nyTrip('z-other', [35, 65], 'express')]);
  const rows = departures(ds);
  expect(nyNowLiveBatches(rows).map(batch => batch.length)).toEqual([50, 4]);
  for (const failSecond of [true, false]) {
    const fetchBatch = vi.fn(async (url: RequestInfo | URL) => {
      const queries = jsonQueries(url);
      if (failSecond && queries.length < 50) return new Response(null, { status: 503 });
      return Response.json(nyPacket(ds, queries, q => q.tripId === 'long' && q.stopIndex === 0 ?
        { updatedAt: nyAt(-2/3), ...(kind === 'cancelled' ? { cancelledAt: nyAt(-2/3) } : kind === 'destination-skipped' ?
          { destinationSkipped: true, boardingSkipped: true } : { departure: prediction(nyAt(kind === 'passed' ? -1 : 50), 0) }) } : {}));
    });
    const run = await loadNyLive(ds, rows, NY_API, () => NY_NOW, signal(), fetchBatch);
    expect(fetchBatch).toHaveBeenCalledTimes(2);
    const result = nyNowOptions(rows, nowWindow, roads, row => nyLiveEvidence(run, row, NY_NOW), run.failedTrips);
    expect(result.find(row => row.dep.tripId === 'z-other')?.boarding).toBe(nyAt(35));
    const long = result.find(row => row.dep.tripId === 'long');
    if (kind === 'cancelled' || kind === 'destination-skipped') expect(long).toBeUndefined();
    else expect(long).toMatchObject({ boarding: !failSecond && kind === 'live' ? nyAt(50) : nyAt(25),
      // A confirmed pass at stop 0 holds even when the sibling batch failed.
      stopId: kind === 'passed' ? 'stop-1' : 'stop-0', liveBoarding: !failSecond && kind === 'live' });
  }
});

it('a failed batch keeps only its own trips scheduled', async () => {
  const ds = withTrips(...Array.from({ length: 55 }, (_, i) => nyTrip('t' + i, [40, 100], 'express')));
  const rows = departures(ds);
  const run = await loadNyLive(ds, rows, NY_API, () => NY_NOW, signal(), async url => {
    const queries = jsonQueries(url);
    if (queries.length === 50) return new Response(null, { status: 503 });
    return Response.json(nyPacket(ds, queries, q => ({ updatedAt: nyAt(-2/3), departure: prediction(nyAt(55), q.stopIndex) })));
  });
  const result = nyNowOptions(rows, nowWindow, roads, row => nyLiveEvidence(run, row, NY_NOW), run.failedTrips);
  expect(result.filter(row => row.boarding === nyAt(40))).toHaveLength(50);
  expect(result.filter(row => row.boarding === nyAt(55))).toHaveLength(5);
});

it('skips a tick while live batches are running and drops a late response after a mode switch', async () => {
  const ds = withTrips(nyTrip('t', [40, 100], 'express'));
  const runs = nyNowRuns(), accept = vi.fn(), skipped = vi.fn();
  let finish: (response: Response) => void = () => { throw new Error('Missing request'); };
  const stale = runs.run(signal => loadNyLive(ds, departures(ds), NY_API, () => NY_NOW, signal,
    async () => new Promise(resolve => { finish = resolve; })), accept);
  await runs.run(skipped, accept);
  expect(skipped).not.toHaveBeenCalled();
  runs.cancel();
  const later: NyNowWindow = nyNowWindow('leave', NY_NOW, nyAt(30))!;
  await runs.run(signal => loadNyLive(ds, departures(ds, later), NY_API, () => NY_NOW, signal,
    async url => Response.json(nyPacket(ds, jsonQueries(url)))), accept);
  const oldRow = departures(ds)[0]!;
  finish(Response.json(nyPacket(ds, [oldRow.query], () => ({ updatedAt: nyAt(-2/3), cancelledAt: nyAt(-2/3) }))));
  await stale;
  expect(accept).toHaveBeenCalledTimes(1);
  expect(accept.mock.calls[0]?.[0].answers.has(nyNowDepartureKey(oldRow))).toBe(true);
  expect(accept.mock.calls[0]?.[0].answers.get(nyNowDepartureKey(oldRow)).item.cancelledAt).toBeUndefined();
});

it('formats the saved answer date in the agency timezone and in both languages', () => {
  const date = Date.parse('2026-12-01T02:00:00Z');
  expect(strings.en.nyNow.savedDate(date, NY_ZONE)).toBe('Road times from Nov 30');
  expect(strings.es.nyNow.savedDate(date, NY_ZONE)).toBe('Tiempos de recorrido del 30 de nov.');
});

it('dates a card by the older of its boarding and arrival predictions', () => {
  const ds = withTrips(nyTrip('t', [30, 39, 48]));
  const [option] = nyNowOptions(departures(ds), nowWindow, roads, () => ({ kind: 'live',
    boarding: prediction(nyAt(30), 0, 'departure', nyAt(-1)), arrival: prediction(nyAt(48), 2, 'arrival', nyAt(-3)) }));
  expect(option!.predictionAt).toBe(nyAt(-3));
});

it('uses the saved Home copy when the phone clock runs a few minutes behind the Worker, not more', async () => {
  const store = memory(), stops = [roadStop(0)];
  const input = { api: NY_API, origin: NY_ORIGIN, stops, home: true, store, signal: signal(), now: NY_NOW };
  await loadNyRoads(input, async () => roadAnswer(['stop-0']));
  const fail = vi.fn(async () => new Response(null, { status: 503 }));
  expect(await loadNyRoads({ ...input, now: NY_NOW - 4 * NY_MIN }, fail)).toMatchObject({ state: 'saved', answer: { askedAt: NY_NOW } });
  expect(fail).not.toHaveBeenCalled();
  expect(await loadNyRoads({ ...input, now: NY_NOW - 6 * NY_MIN }, fail)).toMatchObject({ state: 'saved', outage: true });
  expect(fail).toHaveBeenCalled();
});

it('keeps the Port Authority arrival unknown when the feed publishes only a departure there', () => {
  const missing = nyTrip('missing', [40, 75], 'express');
  missing.arrivals = [missing.times[0]!, null];
  const early = nyTrip('early', [40, 75], 'express');
  early.arrivals = [early.times[0]!, early.times[1]! - 120];
  const rows = departures(withTrips(missing, early));
  expect(rows.find(row => row.dep.tripId === 'missing')?.scheduledArrival).toBeUndefined();
  expect(rows.find(row => row.dep.tripId === 'early')?.scheduledArrival).toBe(nyAt(73));
  const options = nyNowOptions(rows, nowWindow, roads);
  expect(options.find(row => row.dep.tripId === 'missing')).toMatchObject({ arrival: undefined, total: undefined });
  const arrive = nyNowWindow('arrive', NY_NOW, nyAt(120))!;
  expect(named(nyNowOptions(rows, arrive, roads))).toEqual(['early']);
});

it('asks for road times again when a stop moves under the same ID, not when stops are reordered', async () => {
  const store = memory(), stops = [roadStop(0), roadStop(1)];
  const mocked = vi.fn(async (url: URL | RequestInfo, init?: RequestInit) => goodRoads(url, init));
  const input = { api: NY_API, origin: NY_ORIGIN, stops, home: true, store, signal: signal(), now: NY_NOW };
  await loadNyRoads(input, mocked);
  expect((await loadNyRoads({ ...input, stops: [stops[1]!, stops[0]!] }, mocked)).state).toBe('saved');
  expect(mocked).toHaveBeenCalledTimes(1);
  const moved = [{ ...stops[0]!, lat: stops[0]!.lat + 0.01 }, stops[1]!];
  expect((await loadNyRoads({ ...input, stops: moved }, mocked)).state).toBe('complete');
  expect(mocked).toHaveBeenCalledTimes(2);
});

it('uses the complete saved Home copy, not part of a fresh answer, when a later batch fails', async () => {
  const store = memory(), stops = Array.from({ length: 80 }, (_, i) => roadStop(i));
  const old = NY_NOW - 31 * 24 * 3600_000;
  const input = { api: NY_API, origin: NY_ORIGIN, stops, home: true, store, signal: signal(), now: old };
  await loadNyRoads(input, vi.fn(async (_: URL | RequestInfo, init?: RequestInit) =>
    roadAnswer(JSON.parse(String(init?.body)).stops.map((stop: { id: string }) => stop.id), old)));
  const secondFails = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }))
    .mockImplementationOnce(async (url, init) => goodRoads(url, init));
  const result = await loadNyRoads({ ...input, now: NY_NOW }, secondFails);
  expect(result).toMatchObject({ state: 'saved', outage: true });
  expect(result.answer?.stops).toHaveLength(80);
});

it('reports when the phone will not keep Home', () => {
  expect(saveNyHome(memory(), NY_ORIGIN)).toBe(true);
  expect(saveNyHome({ getItem: () => null, setItem: () => { throw new Error('QuotaExceededError'); } }, NY_ORIGIN)).toBe(false);
  expect(saveNyHome(undefined, NY_ORIGIN)).toBe(false);
});

it('waits for a slow road-times answer (20 s) but gives up after the phone timeout', async () => {
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(new DOMException('Deadline', 'TimeoutError')), ms);
    return ctl.signal;
  });
  try {
    const slow = (ms: number) => (url: URL | RequestInfo, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(goodRoads(url, init)), ms);
      init?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(init.signal?.reason); }, { once: true });
    });
    const input = { api: NY_API, origin: NY_ORIGIN, stops: [roadStop(1)], home: false, store: undefined, now: NY_NOW };
    const ok = loadNyRoads({ ...input, signal: signal() }, slow(20_000));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await ok).toMatchObject({ state: 'complete' });
    const late = loadNyRoads({ ...input, signal: signal() }, slow(ROAD_PHONE_TIMEOUT + 1_000));
    await vi.advanceTimersByTimeAsync(ROAD_PHONE_TIMEOUT);
    expect(await late).toEqual({ state: 'unavailable' });
    expect(ROAD_PHONE_TIMEOUT).toBeGreaterThanOrEqual(ROAD_WORKER_DEADLINE + 5_000);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

describe('drives from the road map on the phone', () => {
  const nyStop = (index: number) => ({ ...roadStop(index), lines: ['165'], distanceM: index });
  const stops = [nyStop(0), nyStop(1), nyStop(2)];
  const input = { api: NY_API, origin: NY_ORIGIN, stops, home: false, store: undefined, now: NY_NOW };
  // Near enough to walk, too far to walk, and one the map cannot drive to.
  const onPhone = async () => ({ mapDate: '2026-12-01T00:00:00Z', drives: [{ metres: 800, seconds: 61 }, { metres: 4_000, seconds: 300 }, undefined] });
  const near = { id: 'stop-0', driveMin: 2, driveMeters: 800, driveMiles: .5, walkMin: null };
  const far = { id: 'stop-1', driveMin: 5, driveMeters: 4_000, driveMiles: 2.5, walkMin: null };

  it('shows them at once, then adds walks and the stop the map could not reach', async () => {
    const asked: string[][] = [], first = vi.fn();
    const done = await loadNyRoadTimes({ ...input, signal: signal() }, first, onPhone, async ({ stops }) => {
      expect(first).toHaveBeenCalledOnce();
      asked.push(stops.map(stop => stop.id));
      return { state: 'complete', answer: { askedAt: NY_NOW, stops: [roadTime('stop-0', 9, 900, 10), roadTime('stop-2', 7, 3_000, null)] } };
    });
    expect(first.mock.calls[0]![0]).toMatchObject({ state: 'complete', mapDate: '2026-12-01T00:00:00Z', answer: { stops: [near, far] } });
    expect(asked).toEqual([['stop-2', 'stop-0']]);
    expect(done).toMatchObject({ state: 'complete', answer: { stops: [{ ...near, walkMin: 10 }, far, roadTime('stop-2', 7, 3_000, null)] } });
  });

  it('keeps them when the server fails, and says so only when a stop is left without a time', async () => {
    const down = async () => ({ state: 'unavailable' as const });
    expect(await loadNyRoadTimes({ ...input, signal: signal() }, vi.fn(), onPhone, down)).toMatchObject({ state: 'partial', answer: { stops: [near, far] } });
    expect(await loadNyRoadTimes({ ...input, stops: stops.slice(0, 2), signal: signal() }, vi.fn(), onPhone, down)).toMatchObject({ state: 'complete', answer: { stops: [near, far] } });
  });

  it('gives saved server times with the date they were asked, never as new', async () => {
    const askedAt = NY_NOW - 86_400_000 * 20;
    const done = await loadNyRoadTimes({ ...input, signal: signal() }, vi.fn(), onPhone,
      async () => ({ state: 'saved', outage: true, answer: { askedAt, stops: [roadTime('stop-0', 9, 900, 10), roadTime('stop-2', 7, 3_000, null)] } }));
    expect(done).toEqual({ state: 'saved', mapDate: '2026-12-01T00:00:00Z', answer: { askedAt, stops: [{ ...near, walkMin: 10 }, far, roadTime('stop-2', 7, 3_000, null)] } });
  });

  it('asks the server nothing when every stop is too far to walk, and for every stop without the map', async () => {
    const server = vi.fn(async () => ({ state: 'complete' as const })), first = vi.fn();
    await loadNyRoadTimes({ ...input, stops: [stops[1]!], signal: signal() }, first, async () => ({ mapDate: '2026-12-01T00:00:00Z', drives: [{ metres: 4_000, seconds: 300 }] }), server);
    expect(server).not.toHaveBeenCalled();
    const all = { ...input, signal: signal() };
    await loadNyRoadTimes(all, first, async () => undefined, server);
    expect(server).toHaveBeenCalledExactlyOnceWith(all);
    expect(first).not.toHaveBeenCalled();
  });

  it('drives to every nearby stop from the map, and says so when the server could only be asked about some', async () => {
    const many = Array.from({ length: 200 }, (_, i) => nyStop(i)), asked: number[] = [];
    const server = async ({ stops }: { stops: readonly { id: string }[] }) => {
      asked.push(stops.length);
      return { state: 'complete' as const, answer: { askedAt: NY_NOW, stops: stops.map(({ id }) => roadTime(id)) } };
    };
    const load = (metres?: number) => loadNyRoadTimes({ ...input, stops: many, signal: signal() }, vi.fn(),
      async () => metres === undefined ? undefined : { mapDate: '2026-12-01T00:00:00Z', drives: many.map((_, i) => i || metres < 4_000 ? { metres, seconds: 60 } : undefined) }, server);
    const phone = await load(4_000);
    expect(phone.answer?.stops).toHaveLength(200);
    expect(phone).not.toHaveProperty('limited');
    const walks = await load(800);
    expect(walks.answer?.stops.filter(stop => stop.walkMin !== null)).toHaveLength(80);
    expect(walks).not.toHaveProperty('limited');
    expect(await load()).toMatchObject({ state: 'complete', limited: true });
    expect(asked).toEqual([1, 80, 80]);
  });

  it('keeps every line when the map reaches almost none of the stops', async () => {
    const many = Array.from({ length: 98 }, (_, i) => ({ ...nyStop(i), lines: [i < 90 ? '165' : '164'] }));
    const done = await loadNyRoadTimes({ ...input, stops: many, signal: signal() }, vi.fn(),
      async () => ({ mapDate: '2026-12-01T00:00:00Z', drives: many.map((_, i) => i ? undefined : { metres: 4_000, seconds: 60 }) }),
      async ({ stops }) => ({ state: 'complete', answer: { askedAt: NY_NOW, stops: stops.map(({ id }) => roadTime(id)) } }));
    expect(done.answer?.stops.map(stop => stop.id)).toEqual(expect.arrayContaining(['stop-90', 'stop-91', 'stop-92']));
    expect(done.answer?.stops).toHaveLength(81);
  });

  it('turns to the server after five seconds without the map', async () => {
    vi.useFakeTimers();
    try {
      const terminate = vi.fn();
      vi.stubGlobal('Worker', class { postMessage() {} terminate = terminate; });
      vi.stubGlobal('location', { href: 'https://example.test/' });
      const server = vi.fn(async () => ({ state: 'complete' as const }));
      const done = loadNyRoadTimes({ ...input, signal: signal() }, vi.fn(), undefined, server);
      await vi.advanceTimersByTimeAsync(4_900);
      expect(server).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      await done;
      expect(server).toHaveBeenCalledOnce();
      expect(terminate).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
  });
});
