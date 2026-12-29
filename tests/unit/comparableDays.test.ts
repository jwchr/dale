import { describe, expect, it } from 'vitest';
import type { ConfidenceKey } from '../../src/domain/arrivalConfidence';
import { addArrival, addScheduled, cellFromDays, emptyDaysRow, readSlot, scheduledDays, type DateRule, type DaysRow } from '../../src/domain/arrivalDays';
import { CHECKED_WEATHER, checkedWeather, comparableDates, comparedWith, isOrdinaryDate, type DayWeather } from '../../src/domain/comparableDays';
import { addDays, weekdayType } from '../../src/domain/time';

const clear = (): DayWeather => 'clear';
const SLOT = '420|1', key: ConfidenceKey = { route: '165', direction: 0, stopId: '1', schedMinute: 420, dayType: 'weekday' };
const typeOf = (date: string) => weekdayType(date);
/** Every date from Nov 16 to Jan 8 scheduled and measured: a minute late, or 50 minutes on the dates given. */
function history(bad: readonly string[]) {
  const rows = new Map<string, DaysRow>();
  for (let date = '20261116'; date <= '20270108'; date = addDays(date, 1)) {
    const month = date.slice(0, 6), row = rows.get(month) ?? emptyDaysRow(), service = weekdayType(date), day = +date.slice(6);
    rows.set(month, row);
    addScheduled(row, SLOT, service, day);
    addArrival(row, SLOT, service, { day, second: 0, delaySeconds: bad.includes(date) ? 3000 : 60, method: 's' });
  }
  return [...rows].map(([month, row]) => readSlot(month, row.svc, row.slots[SLOT])!);
}
const cell = (bad: readonly string[], counts?: DateRule) => {
  const found = cellFromDays(history(bad), key, typeOf, 'America/New_York', counts);
  if (!found || found === 'unavailable') throw new Error('no cell');
  return found;
};
const span = { since: '20261116', to: '20270108', missing: [] as string[] };

describe('which past days a question is compared with', () => {
  it('leaves holidays, the days around them and Christmas week out of ordinary weekdays', () => {
    const counts = comparableDates(clear);
    for (const date of ['20261125', '20261126', '20261127', '20261224', '20261225', '20261228', '20261229', '20261230', '20261231', '20270101', '20270102']) expect(counts(date), date).toBe(false);
    for (const date of ['20261124', '20261130', '20261223', '20270104']) expect(counts(date), date).toBe(true);
    expect(isOrdinaryDate('20261229')).toBe(false);
    expect(comparedWith('20261229')).toBe('christmas-week:weekday');
  });

  it('compares an unusual day with the same day of past seasons only', () => {
    const counts = comparableDates(clear, '20271126');
    expect(counts('20261127')).toBe(true);
    expect(counts('20271126')).toBe(false);
    expect(counts('20261126')).toBe(false);
    expect(counts('20261124')).toBe(false);
    // Later in the same Christmas week never compares with its start.
    expect(comparableDates(clear, '20261230')('20261229')).toBe(false);
    expect(comparableDates(clear, '20271229')('20261229')).toBe(true);
  });

  it('leaves out storm days and days not settled yet, for ordinary and unusual questions', () => {
    const weather = (date: string): DayWeather => date === '20261201' || date === '20261127' ? 'left_out' : date === '20261202' ? 'unknown' : 'clear';
    const counts = comparableDates(weather);
    expect(['20261201', '20261202', '20261203'].map(counts)).toEqual([false, false, true]);
    expect(comparableDates(weather, '20271126')('20261127')).toBe(false);
  });

  it('asked for an ordinary date answers like no date at all', () => {
    const asked = comparableDates(clear, '20261210'), none = comparableDates(clear);
    for (let date = '20261116'; date <= '20270108'; date = addDays(date, 1)) expect(asked(date), date).toBe(none(date));
  });

  it('knows the weather checked by hand, and nothing outside it', () => {
    expect(CHECKED_WEATHER.leftOut.map(checkedWeather)).toEqual(['left_out', 'left_out', 'left_out', 'left_out']);
    expect(['20261108', '20261127', '20261223', '20261226', '20261227'].map(checkedWeather)).toEqual(['clear', 'clear', 'clear', 'clear', 'clear']);
    expect(['20261107', addDays(CHECKED_WEATHER.to, 1)].map(checkedWeather)).toEqual([undefined, undefined]);
  });
});

describe('the history read with that rule', () => {
  const unusual = ['20261125', '20261127', '20261224', '20261228', '20261230'];

  it('an unusual day changes nothing in an ordinary answer: counts, records and dates', () => {
    const counts = comparableDates(clear), found = cell(unusual, counts);
    expect(found).toEqual(cell([], counts));
    expect(found.w[0]).toBe(60);
    // Without the rule the same days are the worst ones, so the check above can fail.
    expect(cell(unusual).w[0]).toBe(3000);
  });

  it('a late ordinary day still counts', () => {
    expect(cell(['20261208'], comparableDates(clear)).w[0]).toBe(3000);
  });

  it('leaves the same dates out of both numbers of "measured on N of M"', () => {
    const all = scheduledDays(history([]), 'weekday', typeOf, span)!, ordinary = scheduledDays(history([]), 'weekday', typeOf, { ...span, counts: comparableDates(clear) })!;
    // Nov 25 to 27, Dec 18 (NJ Transit lists the Friday before Christmas), Dec 24 and 25, Dec 28 to 31 and Jan 1.
    expect(all.scheduled - ordinary.scheduled).toBe(11);
    expect(ordinary.measured).toBe(ordinary.scheduled);
  });

  it('a missing schedule on a day left out cuts nothing off', () => {
    const counts = comparableDates(clear);
    expect(scheduledDays(history([]), 'weekday', typeOf, { ...span, missing: ['20261228'], counts })).toEqual(scheduledDays(history([]), 'weekday', typeOf, { ...span, counts }));
    expect(scheduledDays(history([]), 'weekday', typeOf, { ...span, missing: ['20261222'], counts })!.from).toBe('20261223');
  });
});
