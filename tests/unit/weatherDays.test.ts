import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArrivalConfidence } from '../../worker/arrival-confidence';
import { WeatherDays } from '../../worker/weather-days';
import { parseConfidenceQuery, type ArrivalEvent, type ConfidenceKey } from '../../src/domain/arrivalConfidence';
import { CHECKED_WEATHER, seasonsIn, type DayWeather } from '../../src/domain/comparableDays';
import { stormDate, WEATHER_QUARTERS, type WeatherDay } from '../../src/domain/stormDays';
import { harness } from '../helpers/arrivalHistory';
import { liveDataset as ds, NOW } from '../helpers/liveBus';

const at = (date: string, hhmm: string) => Date.parse(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}T${hhmm}:00-05:00`);
const list = (...events: string[]) => JSON.stringify({ features: events.map(event => ({ properties: { status: 'Actual', messageType: 'Alert', event, effective: '2027-01-01T00:00:00-05:00',
  onset: null, ends: '2027-03-01T00:00:00-05:00', expires: '2027-03-01T00:00:00-05:00', geocode: { UGC: ['NJZ104'] }, parameters: {} } })) });
// Two days after the dates checked by hand, so no fixed list decides these.
const START = '20270201', DAY = '20270202', NEXT = '20270203';
const MINUTE = 60_000;
/** A list every `step` minutes from 5 AM to 10 PM. */
const watch = (days: WeatherDays, date: string, text: string | ((minute: number) => string | undefined), step = 5) => {
  for (let m = 0; m < 17 * 60; m += step) { const body = typeof text === 'string' ? text : text(m); if (body !== undefined) days.observe(at(date, '05:00') + m * MINUTE, body); }
};
function store(reserve = () => true) {
  const h = harness(), stopped = vi.fn();
  return { h, stopped, days: new WeatherDays(h.storage, reserve, stopped), again: () => new WeatherDays(h.storage, reserve, stopped) };
}
afterEach(() => vi.restoreAllMocks());

describe('weather rows', () => {
  it('knows a day watched from 5 AM to 10 PM once it is over, but never the day the saving began', () => {
    const { days, again } = store();
    watch(days, START, list());
    watch(days, DAY, list());
    expect(days.on(START, at(NEXT, '09:00'))).toBe('unknown');
    expect(days.on(DAY, at(DAY, '21:59'))).toBe('unknown');
    expect(days.on(DAY, at(DAY, '22:00'))).toBe('clear');
    expect(days.on(NEXT, at(NEXT, '23:00'))).toBe('unknown');
    // The same after a restart: nothing is only in memory.
    expect(again().on(DAY, at(NEXT, '09:00'))).toBe('clear');
    expect(again().on(START, at(NEXT, '09:00'))).toBe('unknown');
  });

  it('leaves out a day with one warning, also after the warning is gone', () => {
    const { days, again } = store();
    watch(days, START, list());
    watch(days, DAY, m => m === 300 ? list('Winter Storm Warning') : list());
    expect(days.on(DAY, at(DAY, '12:00'))).toBe('left_out');
    expect(again().on(DAY, at(NEXT, '12:00'))).toBe('left_out');
  });

  it('writes about 68 small rows a day, not one a minute', () => {
    const reserve = vi.fn(() => true), { h, days } = store(reserve);
    watch(days, START, list(), 1);
    expect(reserve).toHaveBeenCalledTimes(WEATHER_QUARTERS);
    expect(reserve).toHaveBeenLastCalledWith(1, expect.any(Number));
    expect(String(h.db.prepare('SELECT body FROM dale_weather_days').get()!.body).length).toBeLessThan(200);
  });

  it('does not mark a quarter hour for an unreadable list, and never throws', () => {
    const { h, days } = store();
    for (const text of ['', 'not json', '{}', 'null', '{"features":[{}]}']) expect(() => days.observe(at(DAY, '12:00'), text)).not.toThrow();
    days.observe(at(DAY, '04:59'), list('Blizzard Warning'));
    days.observe(at(DAY, '22:00'), list('Blizzard Warning'));
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM dale_weather_days').get()!.n).toBe(0);
  });

  it('tries a refused save again with every list, also when the day is over, and reports it after half an hour', () => {
    let room = true;
    const { stopped, days, again } = store(() => room);
    watch(days, START, list());
    // No room from 9 PM on: four quarter hours are missing until a list after 10 PM saves them.
    watch(days, DAY, m => { room = m < 960; return list(); });
    expect(again().on(DAY, at(NEXT, '12:00'))).toBe('unknown');
    expect(stopped.mock.calls[0]).toEqual(['write-budget', at(DAY, '21:30')]);
    days.observe(at(NEXT, '05:00'), list());
    room = true;
    days.observe(at(NEXT, '05:01'), list());
    expect(again().on(DAY, at(NEXT, '12:00'))).toBe('clear');
  });

  it('writes a new warning without spare writes, so a restart right after it does not turn the day clear', () => {
    let room = true;
    const { days, again } = store(() => room);
    watch(days, START, list());
    watch(days, DAY, m => { if (m > 425) return; room = m !== 425; return m === 425 ? list('Flash Flood Warning') : list(); });
    room = true;
    const after = again();
    watch(after, DAY, m => m > 425 ? list() : undefined);
    expect(after.on(DAY, at(NEXT, '12:00'))).toBe('left_out');
  });

  it('keeps a warning that a failing store could not take, and saves it later, with or without spare writes', () => {
    let room = true;
    const { h, days, again } = store(() => room);
    watch(days, START, list());
    const exec = vi.spyOn(h.storage.sql, 'exec').mockImplementation(() => { throw new Error('full'); });
    days.observe(at(DAY, '12:00'), list('Ice Storm Warning'));
    expect(days.on(DAY, at(DAY, '12:01'))).toBe('left_out');
    exec.mockRestore();
    room = false;
    days.observe(at(DAY, '12:20'), list());
    expect(again().on(DAY, at(NEXT, '12:00'))).toBe('left_out');
  });

  it('leaves an unreadable row alone and does not know its date', () => {
    const { h, again } = store();
    h.db.prepare('INSERT INTO dale_weather_days(date,body) VALUES(?,?)').run(DAY, '{broken');
    const days = again();
    watch(days, DAY, list());
    expect(days.on(DAY, at(NEXT, '12:00'))).toBe('unknown');
    expect(h.db.prepare('SELECT body FROM dale_weather_days').get()!.body).toBe('{broken');
  });

  it('lets the dates checked by hand win, and counts finished dates only', () => {
    const { h, again } = store(), last = CHECKED_WEATHER.to;
    h.db.prepare('INSERT INTO dale_weather_days(date,body) VALUES(?,?)').run('20261126', JSON.stringify({ v: 1, warnings: [], quarters: '1'.repeat(WEATHER_QUARTERS) }));
    const days = again();
    expect(days.on('20261126', NOW)).toBe('left_out');
    const checked = CHECKED_WEATHER.leftOut.length, noon = at(last, '12:00');
    // The morning after the last checked date, everything is settled; two days on, one date is not.
    expect(days.health(noon + 86_400_000)).toEqual({ leftOutDates: checked, unknownDates: 0 });
    expect(days.health(noon + 2 * 86_400_000)).toEqual({ leftOutDates: checked, unknownDates: 1 });
  });
});

describe("today's storm warning", () => {
  const seen = (from: number, to: number, warnings = ['Winter Storm Warning']): WeatherDay =>
    ({ v: 1, warnings, quarters: Array.from({ length: WEATHER_QUARTERS }, (_, i) => i >= from && i <= to ? '1' : '0').join('') });
  it('shows once a warning started and stays that day while the list is read', () => {
    expect(stormDate(DAY, undefined, at(DAY, '10:00'))).toBeUndefined();
    expect(stormDate(DAY, seen(0, 20, []), at(DAY, '10:00'))).toBeUndefined();
    expect(stormDate(DAY, seen(0, 20), at(DAY, '10:00'))).toBe(DAY);
    // Last read in the 9:45 AM quarter hour: still shown at 10:44, no longer from 10:45.
    expect(stormDate(DAY, seen(0, 19), at(DAY, '10:44'))).toBe(DAY);
    expect(stormDate(DAY, seen(0, 19), at(DAY, '10:45'))).toBeUndefined();
    expect(stormDate(DAY, seen(0, 67), at(DAY, '23:59'))).toBe(DAY);
    expect(stormDate(DAY, seen(0, 60), at(DAY, '23:00'))).toBeUndefined();
  });
  it('is for the date of now, so midnight ends it', () => {
    const { days } = store();
    watch(days, DAY, list('Blizzard Warning'));
    expect(days.storm(at(DAY, '23:59'))).toBe(DAY);
    expect(days.storm(at(NEXT, '00:01'))).toBeUndefined();
  });
});

describe('like compared with like', () => {
  const key: ConfidenceKey = { route: '165', direction: 0, stopId: '1', schedMinute: 420, dayType: 'weekday' };
  const ORDINARY = ['20270112', '20270113', '20270114', '20270119', '20270120', '20270121'], STORM = '20270122', UNKNOWN = '20270125';
  const events = (dates: string[], delaySeconds: number, k = key) => dates.map((serviceDate): ArrivalEvent => ({ key: k, serviceDate, delaySeconds, serviceId: 'WK',
    schedSecond: 0, how: 'stop-call', arrivedAt: at(serviceDate, '07:00') + (k.schedMinute - 420) * MINUTE + delaySeconds * 1000 }));
  const weather = (date: string): DayWeather => date === STORM ? 'left_out' : date === UNKNOWN ? 'unknown' : 'clear';
  function history(...groups: ArrivalEvent[][]) {
    const h = harness(), confidence = new ArrivalConfidence(h.storage, ds, 'ctx');
    expect(confidence.apply(groups.flat(), at('20290101', '12:00'), () => true)).not.toBe(false);
    return confidence;
  }

  it('an ordinary question counts no holiday, Christmas-week, storm or not-known day, in the counts or the records', () => {
    const plain = history(events(ORDINARY, 180)).answer(key, false, { weather });
    const mixed = history(events(ORDINARY, 180), events(['20261127', '20261228', STORM, UNKNOWN], 3000)).answer(key, false, { weather });
    expect(mixed).toEqual(plain);
    expect(mixed).toMatchObject({ state: 'ready', samples: 6, compared: 'ordinary', worst: { minutes: 3 } });
    // Without the rule they would have counted.
    expect(history(events(ORDINARY, 180), events([STORM], 3000)).answer(key)).toMatchObject({ samples: 7, worst: { minutes: 50 } });
  });

  it('with only ordinary, clear days the answer is the old one plus its name', () => {
    const confidence = history(events(ORDINARY, 180));
    for (const pool of [false, true]) expect(confidence.answer(key, pool, { weather })).toEqual({ ...confidence.answer(key, pool), compared: 'ordinary' });
  });

  it('a holiday counts every bus of the hour on the same day of past seasons, and never of its own', () => {
    // Black Friday 2026, 2027 and 2028.
    const hour = (date: string, buses: number) => Array.from({ length: buses }, (_, i) => events([date], 60 * i, { ...key, schedMinute: 420 + i * 10 })).flat();
    const all = history(hour('20261127', 5), hour('20271126', 2), events(ORDINARY, 3000), events(['20261228'], 3000));
    expect(all.answer(key, false, { weather, date: '20271126' })).toMatchObject({ state: 'ready', scope: 'hour', samples: 5, days: 1, hour: 7, pastSeasons: 1, compared: expect.stringMatching(/^named:/) });
    expect(all.answer(key, false, { weather, date: '20281124' })).toMatchObject({ state: 'ready', samples: 7, days: 2, pastSeasons: 2 });
    expect(all.answer(key, false, { weather, date: '20261127' })).toMatchObject({ state: 'insufficient', samples: 0, pastSeasons: 0 });
    expect(history(hour('20261127', 4)).answer(key, false, { weather, date: '20271126' })).toMatchObject({ state: 'insufficient', samples: 4, pastSeasons: 1 });
    // A storm on last year's day leaves nothing to compare with.
    expect(all.answer(key, false, { weather: () => 'left_out', date: '20271126' })).toMatchObject({ state: 'insufficient', samples: 0, pastSeasons: 0 });
  });

  it('a stop time with five years of its own holiday still counts with the rest of its hour', () => {
    const fridays = ['20261127', '20271126', '20281124', '20291123', '20301129'];
    const confidence = history(events(fridays, 60), events(['20261127'], 60, { ...key, schedMinute: 430 }));
    expect(confidence.answer(key, false, { weather, date: '20311128' })).toMatchObject({ samples: 6, days: 5, pastSeasons: 5 });
  });

  it('carries the storm date, and the old table refuses to answer for one date', () => {
    const h = harness(), old = new ArrivalConfidence(h.storage, ds, 'ctx', undefined, false);
    expect(history(events(ORDINARY, 180)).answer(key, false, { weather, stormDate: DAY })).toMatchObject({ stormDate: DAY });
    expect(() => old.answer(key, false, { weather, date: '20271126' })).toThrow();
    expect(old.answer(key, false, { weather })).not.toHaveProperty('compared');
  });

  it('January 1 and 2 belong to the season before', () => {
    expect(seasonsIn(['20261224', '20261228', '20270102'])).toBe(1);
    expect(seasonsIn(['20270102', '20271228'])).toBe(2);
    expect(seasonsIn([])).toBe(0);
  });
});

describe('the date in the question', () => {
  const base = 'route=165&stop=1&dir=0&sched=07:00&day=weekday';
  const everyDay = { ...ds, calendars: Object.fromEntries(Object.entries(ds.calendars).map(([id, c]) => [id, { ...c, start: '20261101', end: '20261231', days: [true, true, true, true, true, true, true] }])) } as unknown as typeof ds;
  const ask = (more: string) => parseConfidenceQuery(new URLSearchParams(base + more), everyDay);
  it('takes a holiday or Christmas-week date of this schedule, last and once', () => {
    expect(ask('&date=20261127')).toMatchObject({ date: '20261127' });
    expect(ask('&date=20261228')).toMatchObject({ date: '20261228' });
    expect(ask('')).not.toHaveProperty('date');
    for (const bad of ['&date=20261201', '&date=20281124', '&date=20261332', '&date=2026-11-27', '&date=', '&date=20261127&date=20261127', '&date=20261127&pool=hour', '&pool=hour&date=20261127'])
      expect(ask(bad), bad).toBeUndefined();
  });
});
