import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { forecastFrom, hourGuesses, SLOTS, type Guess, type HalfHours } from '../../src/domain/crossingForecast';
import { CrossingHistory } from '../../worker/crossing-history';
import type { HistoryStorage } from '../../worker/history-journal';

/** One date where the GW Bridge's upper level to New York took `minutes` in the half hour from 5 PM. */
const FIVE_PM = 34;
const day = (minutes: number | null, slot = FIVE_PM): HalfHours => ({ 'upper-ToNY': Array.from({ length: SLOTS }, (_, i) => i === slot ? minutes : null) });
const guessAt = (days: Record<string, HalfHours>, today: string, weekday: number, slot = FIVE_PM) =>
  forecastFrom(new Map(Object.entries(days)), today, 0).crossings['upper-ToNY']?.[weekday]?.[slot];

describe('the usual minutes for a time of day', () => {
  // Dec 14, 2026 is a Monday.
  it('counts the same weekday twice among the weekdays', () => {
    const days = { 20261207: day(30), 20261208: day(10), 20261209: day(10) };
    expect(guessAt(days, '20261214', 0)?.[1]).toBe(30);
    expect(guessAt(days, '20261214', 1)?.[1]).toBe(10);
  });
  it('keeps Saturday, Sunday and weekdays apart, and says nothing from one date alone', () => {
    const days = { 20261205: day(50), 20261212: day(60), 20261213: day(20), 20261211: day(5), 20261210: day(5) };
    expect(guessAt(days, '20261214', 5)).toEqual([50, 60, 60]);
    expect(guessAt(days, '20261214', 6)).toBeNull();
    expect(guessAt(days, '20261214', 4)?.[2]).toBe(5);
  });
  it('leaves out holidays, today, and dates more than four weeks back', () => {
    const days = { 20261124: day(12), 20261126: day(90), 20261201: day(14), 20261223: day(70), 20261101: day(70) };
    const body = forecastFrom(new Map(Object.entries(days)), '20261222', 7);
    expect(body).toMatchObject({ v: 1, at: 7, from: '20261124', to: '20261201', dates: 2 });
    expect(body.crossings['upper-ToNY']![1]![FIVE_PM]).toEqual([12, 14, 14]);
  });
  it('lets the half hours on either side count, and no others', () => {
    const days = { 20261208: day(10, 33), 20261209: day(20, 35), 20261210: day(90, 36) };
    expect(guessAt(days, '20261214', 0)).toEqual([10, 20, 20]);
  });
});

describe('the hours ahead', () => {
  const slots: (Guess | null)[] = Array.from({ length: SLOTS }, (_, i): Guess | null => i < 2 ? null : [10, 20, 30]);
  it('leans toward how the crossing runs now, less and less, and never below its quickest', () => {
    const hours = hourGuesses(slots, 17, { minuteOfDay: 16 * 60 + 30, minutes: 40 });
    expect(hours.slice(0, 4).map(hour => hour?.likely)).toEqual([35, 30, 25, 20]);
    expect(hourGuesses(slots, 17, { minuteOfDay: 16 * 60 + 30, minutes: 2 })[0]).toEqual({ hour: 17, low: 10, likely: 10, high: 17 });
  });
  it('is the plain usual without a live time, and blank where nothing is known', () => {
    expect(hourGuesses(slots, 0)[0]).toBeNull();
    expect(hourGuesses(slots, 0)[5]).toEqual({ hour: 5, low: 10, likely: 20, high: 30 });
    expect(hourGuesses(undefined, 22)).toEqual([null, null]);
  });
});

describe('keeping each half hour', () => {
  const dbs: DatabaseSync[] = [];
  afterEach(() => dbs.splice(0).forEach(db => db.close()));
  function harness(earlier?: Record<string, HalfHours>) {
    const db = new DatabaseSync(':memory:'); dbs.push(db);
    let allowed = true, broken = false;
    const stops: string[] = [];
    const storage: HistoryStorage = {
      sql: { databaseSize: 4096, exec(q, ...b) {
        // The row of unfinished work still saves, as when one date's row alone cannot be written.
        if (broken && q.startsWith('INSERT') && b[0] !== 'unfinished') throw Error('synthetic failure');
        const rows = db.prepare(q).all(...b) as Record<string, unknown>[];
        return { toArray: () => rows };
      } },
      transactionSync: cb => cb(),
    };
    const make = () => new CrossingHistory(storage, () => allowed, reason => stops.push(reason), earlier);
    const saved = () => Object.fromEntries(db.prepare("SELECT date, body FROM dale_crossing_days WHERE date <> 'unfinished'").all().map(row => [String(row.date), JSON.parse(String(row.body)) as HalfHours]));
    return { make, saved, stops, allow: (on: boolean) => { allowed = on; }, breakWrites: (on: boolean) => { broken = on; } };
  }
  const at = (clock: string, date = '2026-12-14') => Date.parse(`${date}T${clock}:00-05:00`);
  /** As the live feed sends it: the clock is Eastern, like "5:54 PM". */
  const upper = (when: number, minutes: number, extra = {}) => [{ crossingDisplayName: 'George Washington Bridge', facilityModifier: 'Upper Level', travelDirection: 'ToNY',
    routeTravelTime: minutes, isCrossingClosed: false, isDataAvailable: true,
    timeStamp: new Date(when).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' }).replace('\u202f', ' '), ...extra }];

  it('saves the middle reading once, when the half hour ends', () => {
    const h = harness(), history = h.make();
    for (const [clock, minutes] of [['17:01', 50], ['17:10', 20], ['17:29', 30]] as const) history.observe(at(clock), upper(at(clock), minutes));
    expect(h.saved()).toEqual({});
    history.observe(at('17:30'), upper(at('17:30'), 99));
    expect(h.saved()['20261214']!['upper-ToNY']![34]).toBe(30);
    expect(h.saved()['20261214']!['upper-ToNY']![35]).toBeNull();
  });
  it('files the half hour before midnight under its own date', () => {
    const h = harness(), history = h.make();
    history.observe(at('23:45'), upper(at('23:45'), 11));
    history.observe(at('00:01', '2026-12-15'), upper(at('00:01', '2026-12-15'), 12));
    expect(h.saved()).toEqual({ 20261214: { 'upper-ToNY': expect.arrayContaining([11]) } });
    expect(h.saved()['20261214']!['upper-ToNY']![47]).toBe(11);
  });
  it('keeps nothing from a closed crossing or an old reading', () => {
    const h = harness(), history = h.make();
    history.observe(at('17:01'), upper(at('17:01'), 5, { isCrossingClosed: true }));
    history.observe(at('17:20'), upper(at('15:20'), 5));
    history.observe(at('17:31'), []);
    expect(h.saved()).toEqual({});
  });
  it.each(['refused', 'failed'] as const)('holds four hours of %s writes, then saves them all', kind => {
    const h = harness(), history = h.make(), stop = (on: boolean) => kind === 'refused' ? h.allow(!on) : h.breakWrites(on);
    stop(true);
    for (let i = 0; i <= 8; i++) { const when = at('10:01') + i * 1_800_000; history.observe(when, upper(when, 10 + i)); }
    expect(h.stops).toEqual([]);
    stop(false);
    history.observe(at('14:02'), upper(at('14:02'), 1));
    expect(h.saved()['20261214']!['upper-ToNY']!.slice(20, 28)).toEqual([10, 11, 12, 13, 14, 15, 16, 17]);
  });
  it('counts a half hour that is saved after the day it belongs to was read', () => {
    const h = harness({ 20261207: day(20, 47), 20261208: day(20, 47) }), history = h.make();
    history.observe(at('23:45'), upper(at('23:45'), 40));
    expect(history.forecast(at('00:00', '2026-12-15'))).toMatchObject({ dates: 2 });
    history.observe(at('00:01', '2026-12-15'), upper(at('00:01', '2026-12-15'), 12));
    expect(history.forecast(at('00:02', '2026-12-15'))).toMatchObject({ dates: 3 });
  });
  it('goes on after a restart inside a half hour, and keeps the ones still waiting', () => {
    const h = harness();
    h.breakWrites(true);
    const first = h.make();
    first.observe(at('16:45'), upper(at('16:45'), 70));
    first.observe(at('17:01'), upper(at('17:01'), 50));
    first.observe(at('17:10'), upper(at('17:10'), 20));
    expect(h.saved()).toEqual({});
    h.breakWrites(false);
    const second = h.make();
    second.observe(at('17:29'), upper(at('17:29'), 30));
    h.make().observe(at('17:31'), upper(at('17:31'), 99));
    expect(h.saved()['20261214']!['upper-ToNY']!.slice(33, 36)).toEqual([70, 30, null]);
  });
  it('reports a half hour it has to give up', () => {
    const h = harness(), history = h.make();
    h.allow(false);
    for (let i = 0; i <= 9; i++) { const when = at('10:01') + i * 1_800_000; history.observe(when, upper(when, 10 + i)); }
    expect(h.stops).toEqual(['write-budget']);
  });
  it('joins the dates before it to its own, after a restart too, and works the forecast out once a day', () => {
    const earlier = { 20261207: day(20), 20261214: { 'upper-ToNY': Array.from({ length: SLOTS }, (_, i) => i === 20 ? 77 : null) } } as Record<string, HalfHours>;
    const h = harness(earlier);
    const first = h.make();
    first.observe(at('17:01'), upper(at('17:01'), 40));
    first.observe(at('17:31'), upper(at('17:31'), 41));
    const history = h.make(), body = history.forecast(at('08:00', '2026-12-15'));
    expect(body).toMatchObject({ from: '20261207', to: '20261214', dates: 2 });
    expect(body.crossings['upper-ToNY']![0]![FIVE_PM]).toEqual([20, 40, 40]);
    expect(history.forecast(at('20:00', '2026-12-15'))).toBe(body);
    expect(history.forecast(at('08:00', '2026-12-16'))).not.toBe(body);
  });
});
