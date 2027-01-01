import { afterEach, describe, expect, it, vi } from 'vitest';
import { addToCell, confidenceKeyFor, historyDeparture, confidenceQueryString, parseConfidenceAnswer, parseConfidenceQuery, summarize,
  type ArrivalEvent, type ConfidenceCell, type ConfidenceKey } from '../../src/domain/arrivalConfidence';
import { clearArrivalConfidenceCache, loadArrivalConfidence } from '../../src/data/arrivalConfidence';
import { comparedWith } from '../../src/domain/comparableDays';
import { njtNamedHolidaysIn } from '../../src/domain/holidays';
import { comparedName } from '../../src/ui/comparedStrings';
import { howSureHourRange } from '../../src/ui/howSureStrings';
import { demoAnswer, tooFewPast } from '../../src/ui/HowSure';
import { hourNote } from '../../src/ui/BusCheck';
import { liveDataset as ds } from '../helpers/liveBus';

// Synthetic only: T1 (route 165) at stop "1" at 7:00 AM on weekdays.
const key: ConfidenceKey = { route: '165', direction: 0, stopId: '1', schedMinute: 7 * 60, dayType: 'weekday' };
const DATES = ['20261102', '20261103', '20261104', '20261105', '20261106', '20261109'];
const at = (d: string) => Date.parse(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}T07:00:00-05:00`);
const ev = (d: string, delay: number): ArrivalEvent => ({ key, serviceDate: d, arrivedAt: at(d) + delay * 1000, delaySeconds: delay });
const ready = () => summarize(DATES.reduce<ConfidenceCell | undefined>((c, d, i) => addToCell(c, ev(d, i * 90)), undefined), key,
  'NJ Transit GTFS-RT G2, measured by Dale') as Extract<ReturnType<typeof summarize>, { state: 'ready'; scope?: 'trip' }>;
const pooledReady = () => {
  const { worst: _worst, best: _best, earliest: _earliest, ...totals } = ready();
  return { ...totals, scope: 'hour' as const, days: 5, hour: 7 };
};
const dep = () => {
  const trip = ds.trips.find((t) => t.id === 'T1')!, pattern = ds.patterns.find((p) => p.id === trip.patternId)!;
  const route = ds.routes.find((r) => r.id === pattern.routeId)!;
  return { tripId: trip.id, serviceDate: '20261104', route, pattern, stopIndex: pattern.stopIds.indexOf('1') };
};

describe('How sure are we? query', () => {
  it('builds the Worker key from a departure and round-trips through the strict endpoint parser', () => {
    const k = confidenceKeyFor(ds, dep())!;
    expect(k).toEqual(key);
    expect(parseConfidenceQuery(new URLSearchParams(confidenceQueryString(k)), ds)).toEqual(key);
  });
  it('asks nothing for an estimated stop time or a route outside the corridor', () => {
    const d = dep(), trip = ds.trips.find((t) => t.id === 'T1')!;
    expect(confidenceKeyFor({ ...ds, trips: ds.trips.map((t) => t === trip ? { ...t, estimated: [d.stopIndex] } : t) }, d)).toBeUndefined();
    expect(confidenceKeyFor(ds, { ...d, route: { ...d.route, shortName: '999' } })).toBeUndefined();
  });
});

describe('history for a bus that starts its trip where the rider boards', () => {
  // A bus waits at its first stop, so no arrival is ever counted there (Jeff, Dec 4, 2026: the 10:10 PM 165 showed 0 of 5).
  const first = () => ({ ...dep(), departs: Date.parse('2026-11-04T07:00:00-05:00'), estimated: false });
  it('uses the stop where the rider gets off, with its own scheduled time', () => {
    const h = historyDeparture(ds, first(), '3');
    expect(h.stopIndex).toBe(2);
    expect(h.departs).toBe(Date.parse('2026-11-04T07:40:00-05:00'));
    expect(confidenceKeyFor(ds, h)).toEqual({ ...key, stopId: '3', schedMinute: 7 * 60 + 40 });
  });
  it('asks nothing when the stop to get off has only an estimated time', () => {
    const h = historyDeparture(ds, first(), '2');
    expect(h.estimated).toBe(true);
    expect(confidenceKeyFor(ds, h)).toBeUndefined();
  });
  it('matches a saved Port Authority stop to the trip\'s other Port Authority stop (Codex and CodeRabbit, PR 408)', () => {
    const pa = { ...ds, stops: [...ds.stops.map(s => s.id === '3' ? { ...s, terminal: 'PABT' as const } : s), { id: 'P2', name: 'PORT AUTHORITY', terminal: 'PABT' as const }] };
    expect(historyDeparture(pa, first(), 'P2').stopIndex).toBe(2);
  });
  it('keeps the boarding stop when the rider boards later or the stop to get off is not on the trip', () => {
    const later = { ...first(), stopIndex: 1 };
    expect(historyDeparture(ds, later, '3')).toBe(later);
    const d = first();
    expect(historyDeparture(ds, d, 'nowhere')).toBe(d);
    expect(historyDeparture(ds, d, undefined)).toBe(d);
    expect(historyDeparture(ds, d, '1')).toBe(d);
  });
});

describe('How sure are we? answer check', () => {
  it('accepts the Worker answer for the asked key and its insufficient form', () => {
    const r = ready();
    expect(parseConfidenceAnswer(JSON.parse(JSON.stringify(r)), key)).toEqual(r);
    const low = summarize(undefined, key, 'x');
    expect(parseConfidenceAnswer(low, key)).toEqual(low);
  });
  it('treats a legacy ready answer as trip scope and preserves the demo shape', () => {
    const { scope: _scope, ...legacy } = ready();
    expect(parseConfidenceAnswer(legacy, key)).toEqual({ ...legacy, scope: 'trip' });
    expect(demoAnswer(key, DATES[0]!, at(DATES[0]!))).not.toHaveProperty('scope');
  });
  it('validates hour metadata and copies only known answer fields, including nested fields', () => {
    const r = pooledReady();
    const raw = { ...r, extra: true, trips: 2, query: { ...r.query, extra: true },
      oneMinute: r.oneMinute.map((bucket) => ({ ...bucket, extra: true })),
      fiveMinute: r.fiveMinute.map((bucket) => ({ ...bucket, extra: true })), uncertainty: { ...r.uncertainty, extra: true } };
    expect(parseConfidenceAnswer(raw, key)).toEqual(r);
    expect(parseConfidenceAnswer(r, key)).not.toBe(r);
    const trip = ready();
    expect(parseConfidenceAnswer({ ...trip, worst: { ...trip.worst, extra: true } }, key)).toEqual(trip);
    for (const invalid of [{ scope: 'route' }, { scope: null }, { worst: trip.worst }, { best: trip.best }, { earliest: trip.earliest },
      { days: 4 }, { days: 5.5 }, { days: r.samples + 1 }, { days: undefined }, { hour: '7' }, { hour: 8 }, { hour: undefined }])
      expect(parseConfidenceAnswer({ ...r, ...invalid }, key), JSON.stringify(invalid)).toBeUndefined();
    const low = summarize(undefined, key, 'x');
    expect(parseConfidenceAnswer({ ...low, query: { ...low.query, extra: true } }, key)).toEqual(low);
    expect(parseConfidenceAnswer({ ...low, scope: 'hour' }, key)).toBeUndefined();
    expect(parseConfidenceAnswer({ ...low, scope: 'route' }, key)).toBeUndefined();
  });
  it('rejects another stop or time, counts that do not add up, and bad records', () => {
    const r = ready();
    expect(parseConfidenceAnswer(r, { ...key, stopId: '3' })).toBeUndefined();
    expect(parseConfidenceAnswer(r, { ...key, schedMinute: 7 * 60 + 1 })).toBeUndefined();
    expect(parseConfidenceAnswer({ ...r, samples: r.samples + 1 }, key)).toBeUndefined();
    expect(parseConfidenceAnswer({ ...r, oneMinute: r.oneMinute.slice(1) }, key)).toBeUndefined();
    expect(parseConfidenceAnswer({ ...r, worst: { ...r.worst, serviceDate: '2026-13-01' } }, key)).toBeUndefined();
    expect(parseConfidenceAnswer({ ...r, state: 'insufficient' }, key)).toBeUndefined();
    expect(parseConfidenceAnswer({ ...r, worst: { ...r.worst, minutes: r.worst.minutes + 1 } }, key)).toBeUndefined();
    if (r.state === 'ready') {
      const moved = r.fiveMinute.map((b) => ({ ...b, count: 0 }));
      moved[3] = { ...moved[3]!, count: r.samples };
      expect(r.fiveMinute[3]!.count).not.toBe(r.samples);
      expect(parseConfidenceAnswer({ ...r, fiveMinute: moved }, key)).toBeUndefined();
    }
    expect(parseConfidenceAnswer(null, key)).toBeUndefined();
  });
});

describe('what an answer was compared with', () => {
  const FRIDAY = '20271126', named = { compared: 'named:black-friday' };
  const low = (more: object) => ({ ...summarize(undefined, key, 'x'), ...more });
  it('keeps the name of ordinary days and the storm date, and accepts an older server that names nothing', () => {
    expect(parseConfidenceAnswer({ ...ready(), compared: 'ordinary', stormDate: '20261104' }, key)).toEqual({ ...ready(), compared: 'ordinary', stormDate: '20261104' });
    expect(parseConfidenceAnswer({ ...ready(), stormDate: 'today' }, key)).toEqual(ready());
    for (const other of [named, { compared: 'christmas-week:weekday' }, { compared: '' }, { compared: null }, { compared: 'ordinary', pastSeasons: 1 }])
      expect(parseConfidenceAnswer({ ...ready(), ...other }, key), JSON.stringify(other)).toBeUndefined();
  });
  it('accepts an answer about past seasons only for the day that was asked', () => {
    const past = { ...pooledReady(), ...named, pastSeasons: 1, days: 1 };
    expect(parseConfidenceAnswer(past, key, FRIDAY)).toEqual(past);
    // The same answer to the ordinary question, or to another day.
    expect(parseConfidenceAnswer(past, key)).toBeUndefined();
    expect(parseConfidenceAnswer(past, key, '20271225')).toBeUndefined();
    for (const wrong of [{ compared: undefined }, { compared: 'ordinary' }, { pastSeasons: undefined }, { pastSeasons: 0 }, { pastSeasons: 2 }, { days: 0 }])
      expect(parseConfidenceAnswer({ ...past, ...wrong }, key, FRIDAY), JSON.stringify(wrong)).toBeUndefined();
    expect(parseConfidenceAnswer({ ...ready(), ...named, pastSeasons: 1 }, key, FRIDAY)).toBeUndefined();
  });
  it('the bus page says whose trips they are: the buses of its hour, or that holiday in past years', () => {
    const hour = parseConfidenceAnswer({ ...pooledReady(), compared: 'ordinary' }, key)!, past = parseConfidenceAnswer({ ...pooledReady(), ...named, pastSeasons: 1, days: 1 }, key, FRIDAY)!;
    if (hour.state !== 'ready' || hour.scope !== 'hour' || past.state !== 'ready' || past.scope !== 'hour') throw new Error('Invalid fixture');
    expect(hourNote(hour, 'en')).toBe('Too few trips of this bus yet, so these are the weekday buses here between 7 and 8 AM.');
    expect(hourNote(past, 'en')).toBe('These are the buses here between 7 and 8 AM, Black Friday in past years.');
    expect(hourNote(past, 'es')).toBe('Estos son los autobuses aquí entre las 7 y las 8 a. m., el Black Friday de años anteriores.');
  });
  it('says there is no past year yet, or how many buses there are', () => {
    const none = parseConfidenceAnswer(low({ ...named, pastSeasons: 0 }), key, FRIDAY)!, some = parseConfidenceAnswer(low({ ...named, pastSeasons: 1, samples: 3 }), key, FRIDAY)!;
    if (none.state !== 'insufficient' || some.state !== 'insufficient') throw new Error('Invalid fixture');
    expect(tooFewPast(none, 'en')!.title).toBe('No past Black Friday recorded yet.');
    expect(tooFewPast(some, 'en')).toMatchObject({ title: 'Building confidence.', help: '3 of 5 buses measured so far at this hour on Black Friday in past years.' });
    expect(tooFewPast(none, 'es')!.title).toBe('Todavía no hay datos de años anteriores para el Black Friday.');
    expect(tooFewPast(low({ compared: 'ordinary' }) as typeof none, 'en')).toBeUndefined();
    expect(parseConfidenceAnswer(low({ ...named, pastSeasons: 1 }), key, FRIDAY)).toBeUndefined();
  });
  it('has a text in both languages for every named day and Christmas week, and none for ordinary days', () => {
    const days = [2026, 2027, 2028].flatMap(year => [...njtNamedHolidaysIn(year).keys()]).concat('20261228', '20271226');
    expect(days.length).toBeGreaterThan(60);
    for (const day of days) for (const lang of ['en', 'es'] as const) expect(comparedName(comparedWith(day), lang), `${day} ${lang}`).toBeTruthy();
    for (const other of ['ordinary', 'ordinary:weekday', 'named:constructor', 'named:', '']) expect(comparedName(other, 'en'), other).toBeUndefined();
  });
});

describe('How sure are we? hour range', () => {
  it.each([
    [0, '12 and 1 AM', 'las 12 y la 1 a. m.'], [1, '1 and 2 AM', 'la 1 y las 2 a. m.'], [11, '11 AM and 12 PM', 'las 11 a. m. y las 12 p. m.'],
    [12, '12 and 1 PM', 'las 12 y la 1 p. m.'], [13, '1 and 2 PM', 'la 1 y las 2 p. m.'], [14, '2 and 3 PM', 'las 2 y las 3 p. m.'],
    [23, '11 PM and 12 AM', 'las 11 p. m. y las 12 a. m.'], [24, '12 and 1 AM (after midnight)', 'las 12 y la 1 a. m. (después de la medianoche)'],
    [25, '1 and 2 AM (after midnight)', 'la 1 y las 2 a. m. (después de la medianoche)'],
  ])('formats service hour %i on a 12-hour clock in both languages', (hour, en, es) => {
    expect(howSureHourRange(hour, 'en')).toBe(en);
    expect(howSureHourRange(hour, 'es')).toBe(es);
  });
});

describe('How sure are we? fetch', () => {
  afterEach(() => { vi.unstubAllGlobals(); clearArrivalConfidenceCache(); });
  const api = 'https://dale-live.example.workers.dev';
  it('treats 404 as off, a bad body or network error as unavailable, and keeps a good answer 10 minutes', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response('{}', { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await loadArrivalConfidence(api, key, '20261104', 0)).toEqual({ state: 'off' });
    clearArrivalConfidenceCache();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ v: 1, state: 'ready' }), { status: 200 }));
    expect(await loadArrivalConfidence(api, key, '20261104', 0)).toEqual({ state: 'unavailable' });
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    expect(await loadArrivalConfidence(api, key, '20261104', 0)).toEqual({ state: 'unavailable' });
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(ready()), { status: 200 }));
    expect((await loadArrivalConfidence(api, key, '20261104', 1000)).state).toBe('answer');
    expect((await loadArrivalConfidence(api, key, '20261104', 1000 + 9 * 60_000)).state).toBe('answer');
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[3]![0]).toBe(`${api}/v1/arrival-confidence?route=165&stop=1&dir=0&sched=07%3A00&day=weekday`);
    expect(fetchMock.mock.calls[3]![1]).toMatchObject({ credentials: 'omit' });
  });
  it('asks by date for a holiday or Christmas-week day, and only then', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => Response.json(ready()));
    vi.stubGlobal('fetch', fetchMock);
    // An answer that does not name the day is not shown.
    expect(await loadArrivalConfidence(api, key, '20261127', 1000)).toEqual({ state: 'unavailable' });
    expect((await loadArrivalConfidence(api, key, '20261130', 1000)).state).toBe('answer');
    expect(fetchMock.mock.calls.map(([url]) => String(url).split('day=')[1])).toEqual(['weekday&date=20261127', 'weekday']);
  });
  it('keeps the opted-in response in a separate cache entry from the exact request', async () => {
    const trip = ready(), hour = pooledReady();
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json(trip)).mockResolvedValueOnce(Response.json(hour));
    vi.stubGlobal('fetch', fetchMock);
    expect(await loadArrivalConfidence(api, key, '20261104', 1000)).toMatchObject({ answer: trip });
    expect(await loadArrivalConfidence(api, key, '20261104', 1000, true)).toMatchObject({ answer: hour });
    expect(await loadArrivalConfidence(api, key, '20261104', 1001)).toMatchObject({ answer: trip });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `${api}/v1/arrival-confidence?${confidenceQueryString(key)}`, `${api}/v1/arrival-confidence?${confidenceQueryString(key)}&pool=hour`,
    ]);
  });

  it('shares concurrent exact-key calls, retries failure, and refreshes after ten minutes', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockImplementation(async () => Response.json(ready()));
    vi.stubGlobal('fetch', fetchMock);
    const first = loadArrivalConfidence(api, key, '20261104', 1000), second = loadArrivalConfidence(api, key, '20261104', 1000);
    expect(await Promise.all([first, second])).toEqual([{ state: 'unavailable' }, { state: 'unavailable' }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const retriedAt = 2000;
    expect(await loadArrivalConfidence(api, key, '20261104', retriedAt)).toMatchObject({ state: 'answer', fetchedAt: retriedAt });
    expect(await loadArrivalConfidence(api, key, '20261104', retriedAt + 599_999)).toMatchObject({ fetchedAt: retriedAt });
    expect(await loadArrivalConfidence(api, key, '20261104', retriedAt + 600_000)).toMatchObject({ fetchedAt: retriedAt + 600_000 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
