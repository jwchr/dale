import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { dayGuesses, forecastFrom, halfHourly, holidayKind, isHolidayTime, SLOTS, smoothed, type DaySlots, type Guess } from '../../src/domain/crossingForecast';
import { CrossingHistory } from '../../worker/crossing-history';
import type { HistoryStorage } from '../../worker/history-journal';

/** One date where the GW Bridge's upper level to New York took `minutes` in the five minutes from 5 PM. */
const FIVE_PM = 17 * 12;
const day = (minutes: number | null, slot = FIVE_PM): DaySlots => ({ 'upper-ToNY': Array.from({ length: SLOTS }, (_, i) => i === slot ? minutes : null) });
const guessAt = (days: Record<string, DaySlots>, today: string, weekday: number, slot = FIVE_PM) =>
  forecastFrom(new Map(Object.entries(days)), today, 0).crossings['upper-ToNY']?.[weekday]?.[slot];

describe('the usual minutes for a time of day', () => {
  // Dec 14, 2026 is a Monday.
  it('counts the same weekday twice among the weekdays', () => {
    const days = { 20261207: day(30), 20261208: day(26) };
    expect(guessAt(days, '20261214', 0)?.[1]).toBe(30);
    expect(guessAt(days, '20261214', 1)?.[1]).toBe(26);
  });
  it('keeps Saturday, Sunday and weekdays apart, and says nothing from one date alone', () => {
    const days = { 20261205: day(50), 20261212: day(60), 20261213: day(20), 20261211: day(5), 20261210: day(5) };
    expect(guessAt(days, '20261214', 5)).toEqual([55, 55, 55]);
    expect(guessAt(days, '20261214', 6)).toBeNull();
    expect(guessAt(days, '20261214', 4)?.[2]).toBe(5);
  });
  it('leaves out holidays, today, and weekdays more than four weeks back', () => {
    const days = { 20261124: day(12), 20261126: day(90), 20261201: day(14), 20261223: day(70), 20261102: day(70) };
    const body = forecastFrom(new Map(Object.entries(days)), '20261222', 7);
    expect(body).toMatchObject({ v: 2, at: 7, from: '20261124', to: '20261201', dates: 2 });
    expect(body.crossings['upper-ToNY']![1]![FIVE_PM]).toEqual([13, 13, 13]);
  });
  it('looks back eight weeks for a Saturday or Sunday, without the holiday weekends', () => {
    const sundays = { 20261025: day(70), 20261108: day(30), 20261115: day(34), 20261206: day(32), 20261129: day(64), 20261220: day(67) };
    expect(guessAt(sundays, '20261222', 6)).toEqual([31, 32, 34]);
  });
  it('leaves out both days of a weekend that a holiday falls on or beside', () => {
    // Juneteenth is a Saturday in 2027; Labor Day is the Monday, Sep 6, 2027.
    expect(['20270619', '20270620', '20270904', '20270905'].map(isHolidayTime)).toEqual([true, true, true, true]);
    expect(['20270612', '20270613', '20270626', '20270621'].map(isHolidayTime)).toEqual([false, false, false, false]);
  });
  it('leaves out Christmas week, whose weekday mornings are nearly empty, and nothing after it', () => {
    // Monday, Dec 28, 2026 at 6:40 AM: 7 minutes on the upper level, where the past Mondays took about 25.
    expect(['20261224', '20261228', '20261229', '20261230', '20270101'].map(isHolidayTime)).toEqual([true, true, true, true, true]);
    expect(['20261223', '20270104', '20270105'].map(isHolidayTime)).toEqual([false, false, false]);
    expect(guessAt({ 20261214: day(24), 20261221: day(26), 20261228: day(7), 20261229: day(7), 20261230: day(7) }, '20270104', 0)).toEqual([25, 25, 25]);
  });
  it('leaves out an odd day, so one crash does not stretch the range', () => {
    // The upper level at 6 PM, weekdays Nov 30 to Dec 11, 2026: Dec 3 took 109 minutes.
    const usual = { 20261130: day(13), 20261201: day(26), 20261202: day(19), 20261204: day(24), 20261207: day(18), 20261208: day(16), 20261210: day(21), 20261211: day(26) };
    const withCrash = guessAt({ ...usual, 20261203: day(109) }, '20261214', 3)!;
    expect(withCrash).toEqual(guessAt(usual, '20261214', 3));
    expect(withCrash).toEqual([18, 21, 24]);
  });
  it('calls neither of two dates the odd one, and gives no range when only two are left', () => {
    expect(guessAt({ 20261207: day(10), 20261209: day(100) }, '20261214', 1)).toEqual([55, 55, 55]);
    expect(guessAt({ 20261207: day(10), 20261209: day(100) }, '20261214', 0)).toEqual([10, 10, 10]);
    expect(guessAt({ 20261207: day(10), 20261208: day(12), 20261209: day(100) }, '20261214', 3)).toEqual([11, 11, 11]);
  });
  it('guesses a weekday around a holiday from such days alone, with all of them in the range', () => {
    // The upper level at 6 PM. Dec 25 is a holiday itself, Dec 18 had a full rush, Dec 26 is a Saturday.
    const days = { 20261127: day(29), 20261216: day(31), 20261217: day(24), 20261218: day(38), 20261224: day(9), 20261225: day(7), 20261226: day(23), 20261228: day(7), 20261229: day(43), 20261230: day(22) };
    const body = forecastFrom(new Map(Object.entries(days)), '20261231', 0);
    expect(body.holidays!.around).toMatchObject({ from: '20261127', dates: 5 });
    expect(body.holidays!.around!.crossings['upper-ToNY']![FIVE_PM]).toEqual([7, 22, 43]);
    expect(body.holidays!.around!.crossings['upper-ToNY']![FIVE_PM + 1]).toBeNull();
    // One holiday and one holiday Saturday are too few to go by, and Jan 4 is an ordinary Monday.
    expect(Object.keys(body.holidays!)).toEqual(['around']);
    expect(body.crossings['upper-ToNY']![3]![FIVE_PM]).toEqual([24, 24, 24]);
  });
  it('guesses a holiday from holidays, and each day of a holiday weekend from its own', () => {
    const days = { 20261126: day(8), 20261128: day(55), 20261129: day(53), 20261225: day(12), 20261226: day(23), 20261227: day(41), 20261230: day(90) };
    const { holidays } = forecastFrom(new Map(Object.entries(days)), '20261231', 0);
    expect((['off', 'saturday', 'sunday'] as const).map(kind => holidays![kind]!.crossings['upper-ToNY']![FIVE_PM])).toEqual([[10, 10, 10], [39, 39, 39], [47, 47, 47]]);
  });
  it('knows which days a holiday-time date is like', () => {
    expect(['20261126', '20261225', '20270101', '20270531'].map(holidayKind)).toEqual(Array(4).fill('off'));
    // The 4th of July and Christmas on a weekend: the Friday before or the Monday after is the day off.
    expect(['20260703', '20270705', '20271224', '20271227', '20271231'].map(holidayKind)).toEqual(['off', 'off', 'off', 'around', 'off']);
    expect(['20261125', '20261127', '20261224', '20261231', '20270528'].map(holidayKind)).toEqual(Array(5).fill('around'));
    expect(['20270102', '20270103'].map(holidayKind)).toEqual(['saturday', 'sunday']);
    expect(['20261218', '20261219', '20270116', '20270118', '20270104'].map(holidayKind)).toEqual(Array(5).fill(undefined));
  });
  it('sends a kind of holiday once, and a day ahead of the week the app shows', () => {
    const days = new Map(Object.entries({ 20261125: day(8), 20261126: day(8), 20261127: day(9), 20261225: day(7) }));
    // On Dec 17 the week shown ends on Dec 23; Dec 24 joins it at midnight, for a page left open.
    expect(['20261216', '20261217', '20261226'].map(today => Object.keys(forecastFrom(days, today, 0).holidays ?? {}))).toEqual([[], ['around'], ['around', 'off']]);
  });
  it('keeps the usual day for a holiday the roads barely notice, and says nothing of holidays in an ordinary week', () => {
    // Jan 18, 2027 is Martin Luther King Jr. Day, its weekend just before.
    const days = { 20261126: day(8), 20261225: day(12), 20261224: day(9), 20261230: day(22), 20261226: day(23), 20270102: day(23), 20270111: day(20), 20270112: day(22) };
    expect(forecastFrom(new Map(Object.entries(days)), '20270114', 0).holidays).toBeUndefined();
    expect(forecastFrom(new Map(Object.entries(days)), '20270105', 0)).not.toHaveProperty('holidays');
  });
  it('averages the ten minutes on either side of a slot, and no more', () => {
    const at = (slots: Record<number, number>) => smoothed({ 'upper-ToNY': Array.from({ length: SLOTS }, (_, i) => slots[i] ?? null) })['upper-ToNY']!;
    const alone = at({ [FIVE_PM]: 30 });
    // A lone reading would be told apart, so it says nothing.
    expect(alone.every(value => value === null)).toBe(true);
    expect(at({ [FIVE_PM]: 30, [FIVE_PM + 1]: 40 }).slice(FIVE_PM - 3, FIVE_PM + 5)).toEqual([null, null, 35, 35, 35, 35, null, null]);
    expect(at({ [FIVE_PM - 3]: 90, [FIVE_PM - 2]: 20, [FIVE_PM]: 30, [FIVE_PM + 2]: 46, [FIVE_PM + 3]: 90 })[FIVE_PM]).toBe(32);
    expect(at({ 0: 10, 2: 20 })[0]).toBe(15);
    expect(at({ [SLOTS - 1]: 10, [SLOTS - 3]: 20 })[SLOTS - 1]).toBe(15);
  });
  it('gives an older app the slot that starts each half hour', () => {
    const body = forecastFrom(new Map(Object.entries({ 20261208: day(10), 20261209: day(20), 20261210: day(90, FIVE_PM + 1), 20261211: day(90, FIVE_PM + 1) })), '20261214', 7), old = halfHourly(body);
    expect(old).toMatchObject({ v: 1, at: 7, from: '20261208', to: '20261211', dates: 4 });
    expect(old.crossings['upper-ToNY']![0]).toHaveLength(48);
    expect(halfHourly({ ...body, holidays: { around: { from: '', dates: 2, crossings: {} } } })).toEqual(old);
    expect(old.crossings['upper-ToNY']![0]!.flatMap((guess, slot) => guess ? [[slot, guess]] : [])).toEqual([[34, [15, 15, 15]]]);
  });
});

describe('the rest of the day', () => {
  const slots: (Guess | null)[] = Array.from({ length: SLOTS }, (_, i): Guess | null => i < 12 ? null : [10, 20, 30]), half = (16 * 60 + 30) / 5;
  it('leans toward how the crossing runs now, a jam half as much each hour, and never below its quickest', () => {
    const now = dayGuesses(slots, { minuteOfDay: 16 * 60 + 30, minutes: 40 });
    expect([0, 12, 24, 36].map(ahead => now[half + ahead]?.[1])).toEqual([40, 30, 25, 23]);
    expect(now[half - 1]).toEqual([10, 20, 30]);
    expect(dayGuesses(slots, { minuteOfDay: 16 * 60 + 30, minutes: 2 })[half]).toEqual([10, 10, 10]);
  });
  it('keeps an easy day easy: a share of the usual time, still half as far off four hours later', () => {
    // Usually 20 minutes at 4:30 PM and 40 four hours later; today 5 at 4:30.
    const peak = slots.map((guess, i): Guess | null => i === half + 48 ? [36, 40, 48] : guess && [1, 20, 30]);
    const now = dayGuesses(peak, { minuteOfDay: 16 * 60 + 30, minutes: 5 });
    expect([now[half]?.[1], now[half + 48]]).toEqual([5, [18, 20, 24]]);
  });
  it('is the plain usual without a live time or a usual to compare it with, and blank where nothing is known', () => {
    expect(dayGuesses(slots)).toEqual(slots);
    expect(dayGuesses(slots, { minuteOfDay: 10, minutes: 90 })).toEqual(slots);
    expect(dayGuesses(undefined)).toEqual(Array(SLOTS).fill(null));
  });
});

describe('keeping each five minutes', () => {
  const dbs: DatabaseSync[] = [];
  afterEach(() => dbs.splice(0).forEach(db => db.close()));
  function harness(earlier?: Record<string, DaySlots>) {
    const db = new DatabaseSync(':memory:'); dbs.push(db);
    let allowed = true, broken = false;
    const stops: string[] = [];
    const storage: HistoryStorage = {
      sql: { databaseSize: 4096, exec(q, ...b) {
        if (broken && q.startsWith('INSERT')) throw Error('synthetic failure');
        const rows = db.prepare(q).all(...b) as Record<string, unknown>[];
        return { toArray: () => rows };
      } },
      transactionSync: cb => cb(),
    };
    const make = () => new CrossingHistory(storage, () => allowed, reason => stops.push(reason), earlier);
    const saved = () => Object.fromEntries(db.prepare('SELECT date, body FROM dale_crossing_days').all().map(row => [String(row.date), (JSON.parse(String(row.body)) as { middles: DaySlots }).middles]));
    const spoil = (date: string, body = '{') => db.prepare('INSERT INTO dale_crossing_days VALUES(?,?)').run(date, body);
    return { make, saved, spoil, stops, allow: (on: boolean) => { allowed = on; }, breakWrites: (on: boolean) => { broken = on; } };
  }
  const at = (clock: string, date = '2026-12-14') => Date.parse(`${date}T${clock}:00-05:00`);
  /** As the live feed sends it: the clock is Eastern, like "5:54 PM". */
  const upper = (when: number, minutes: number, extra = {}) => [{ crossingDisplayName: 'George Washington Bridge', facilityModifier: 'Upper Level', travelDirection: 'ToNY',
    routeTravelTime: minutes, isCrossingClosed: false, isDataAvailable: true,
    timeStamp: new Date(when).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' }).replace('\u202f', ' '), ...extra }];

  it('saves the middle reading of each five minutes', () => {
    const h = harness(), history = h.make();
    for (const [clock, minutes] of [['17:00', 50], ['17:02', 20], ['17:04', 30], ['17:05', 99]] as const) history.observe(at(clock), upper(at(clock), minutes));
    expect(h.saved()['20261214']!['upper-ToNY']!.slice(FIVE_PM - 1, FIVE_PM + 3)).toEqual([null, 30, 99, null]);
  });
  it('files each reading under its own Eastern date', () => {
    const h = harness(), history = h.make();
    history.observe(at('23:45'), upper(at('23:45'), 11));
    history.observe(at('00:01', '2026-12-15'), upper(at('00:01', '2026-12-15'), 12));
    expect(h.saved()['20261214']!['upper-ToNY']![23 * 12 + 9]).toBe(11);
    expect(h.saved()['20261215']!['upper-ToNY']![0]).toBe(12);
  });
  it('keeps nothing from a closed crossing or an old reading', () => {
    const h = harness(), history = h.make();
    history.observe(at('17:01'), upper(at('17:01'), 5, { isCrossingClosed: true }));
    history.observe(at('17:20'), upper(at('15:20'), 5));
    history.observe(at('17:31'), []);
    expect(h.saved()).toEqual({});
  });
  it.each(['refused', 'failed'] as const)('holds on to %s saves past midnight, reports them after half an hour, then saves them all', kind => {
    const h = harness({ 20261207: day(20, SLOTS - 3), 20261208: day(20, SLOTS - 3) }), history = h.make(), stop = (on: boolean) => kind === 'refused' ? h.allow(!on) : h.breakWrites(on);
    stop(true);
    history.observe(at('23:20'), upper(at('23:20'), 10));
    history.observe(at('23:45'), upper(at('23:45'), 11));
    expect(h.stops).toEqual([]);
    history.observe(at('00:01', '2026-12-15'), upper(at('00:01', '2026-12-15'), 12));
    expect(h.stops).toEqual(['write-budget']);
    expect(h.saved()).toEqual({});
    expect(history.forecast(at('00:02', '2026-12-15'))).toMatchObject({ to: '20261214', dates: 3 });
    stop(false);
    history.observe(at('00:03', '2026-12-15'), []);
    expect(h.saved()['20261214']!['upper-ToNY']!.filter(value => value !== null)).toEqual([10, 11]);
    expect(h.saved()['20261215']!['upper-ToNY']![0]).toBe(12);
  });
  it('takes nothing from a feed stuck since yesterday when its clock time comes around again', () => {
    const h = harness(), history = h.make(), stuck = upper(at('17:15'), 40);
    for (let minute = 0; minute < 3 * 1440; minute++) history.observe(at('17:15') + minute * 60_000, stuck);
    expect(Object.keys(h.saved())).toEqual(['20261214']);
    // A restart in the few minutes when that clock time looks new again remembers it too.
    const restarted = h.make();
    restarted.observe(at('17:16', '2026-12-17'), stuck);
    expect(Object.keys(h.saved())).toEqual(['20261214']);
    history.observe(at('17:20', '2026-12-17'), upper(at('17:20', '2026-12-17'), 25));
    expect(h.saved()['20261217']!['upper-ToNY']![17 * 12 + 4]).toBe(25);
  });
  it('reports a saved row it cannot read, and does not throw', () => {
    const h = harness();
    h.make();
    h.spoil('20261214');
    h.make().observe(at('17:01'), upper(at('17:01'), 50));
    expect(h.stops).toEqual(['read-failed']);
  });
  it('goes on after a restart inside five minutes, and never trades a saved middle for an older one', () => {
    const h = harness();
    h.make().observe(at('17:01'), upper(at('17:01'), 50));
    const second = h.make();
    second.observe(at('17:02'), upper(at('17:02'), 20));
    second.observe(at('17:03'), upper(at('17:03'), 30));
    expect(h.saved()['20261214']!['upper-ToNY']![FIVE_PM]).toBe(30);
    h.make().observe(at('17:06'), upper(at('17:06'), 99));
    expect(h.saved()['20261214']!['upper-ToNY']!.slice(FIVE_PM, FIVE_PM + 2)).toEqual([30, 99]);
  });
  it('joins the dates before it to its own, after a restart too, and works the forecast out once a day', () => {
    const earlier = { 20261207: day(20), 20261214: { 'upper-ToNY': Array.from({ length: SLOTS }, (_, i) => i === 20 ? 77 : null) } } as Record<string, DaySlots>;
    const h = harness(earlier);
    const first = h.make();
    first.observe(at('17:01'), upper(at('17:01'), 38));
    first.observe(at('17:11'), upper(at('17:11'), 42));
    const history = h.make(), body = history.forecast(at('08:00', '2026-12-15'));
    expect(body).toMatchObject({ from: '20261207', to: '20261214', dates: 2 });
    expect(body.crossings['upper-ToNY']![0]![FIVE_PM]).toEqual([30, 30, 30]);
    expect(history.forecast(at('20:00', '2026-12-15'))).toBe(body);
    history.observe(at('23:59'), upper(at('23:59'), 9));
    expect(history.forecast(at('20:01', '2026-12-15'))).not.toBe(body);
    expect(history.forecast(at('08:00', '2026-12-16'))).not.toBe(body);
  });
  it('carries a row of half hours over, so the day of the change keeps its times', () => {
    const halves = (minutes: number, from = 0): string => JSON.stringify({ middles: { 'upper-ToNY': Array.from({ length: 48 }, (_, half) => half < from ? null : minutes) }, now: { slot: 33, minutes: { 'upper-ToNY': [99] } } });
    const h = harness({ 20261207: day(20) });
    h.make();
    h.spoil('20261214', halves(30));
    h.spoil('20261215', halves(40, 33));
    const history = h.make();
    // 20 and 30 on two Mondays.
    expect(history.forecast(at('08:00', '2026-12-15')).crossings['upper-ToNY']![0]![FIVE_PM]).toEqual([25, 25, 25]);
    history.observe(at('17:01', '2026-12-15'), upper(at('17:01', '2026-12-15'), 12));
    const saved = h.saved()['20261215']!['upper-ToNY']!;
    expect(saved).toHaveLength(SLOTS);
    // 4:30 to 5 PM as it was, then the reading at 5:01 PM.
    expect(saved.slice(FIVE_PM - 7, FIVE_PM + 1)).toEqual([null, 40, 40, 40, 40, 40, 40, 12]);
    expect(h.stops).toEqual([]);
  });
});
