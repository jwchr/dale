import { describe, expect, it } from 'vitest';
import { comparableKey, dayGroup, isPastSeasonMatch, serviceDateOf } from '../../src/domain/dayGroup';
import { njtHolidaysIn, njtNamedHolidaysIn } from '../../src/domain/holidays';

describe('Eastern service-date groups', () => {
  it.each([2026, 2027, 2028])('assigns one name to every printed holiday date in %i', (year) => {
    const dates = new Set(njtHolidaysIn(year));
    const names = njtNamedHolidaysIn(year);
    expect(new Set(names.keys())).toEqual(dates);
    expect(new Set(names.values()).size).toBe(dates.size);
    for (const date of dates) {
      expect(dayGroup(date)).toEqual({
        kind: 'named',
        name: names.get(date),
        season: date.endsWith('0101') || date.endsWith('0102') ? year - 1 : year,
      });
    }
  });

  it('uses the stable NJ Transit holiday IDs across the three years', () => {
    const actual = new Set([2026, 2027, 2028].flatMap((year) => [...njtNamedHolidaysIn(year).values()]));
    expect(actual).toEqual(new Set([
      'thanksgiving', 'wed-before-thanksgiving', 'black-friday', 'christmas-eve', 'christmas',
      'day-after-christmas', 'friday-before-christmas', 'new-years-eve', 'friday-before-new-years',
      'new-years-day', 'day-after-new-years', 'mlk', 'presidents', 'good-friday',
      'friday-before-memorial', 'memorial', 'juneteenth', 'friday-before-july-4', 'july-3',
      'july-4', 'july-5', 'friday-before-labor', 'labor', 'columbus', 'veterans',
    ]));
  });

  it.each([
    ['20261225', 'christmas', 2026],
    ['20260703', 'july-3', 2026],
    ['20271224', 'christmas-eve', 2027],
    ['20271231', 'new-years-eve', 2027],
    ['20281229', 'friday-before-new-years', 2028],
    ['20290101', 'new-years-day', 2028],
    ['20290102', 'day-after-new-years', 2028],
  ])('assigns %s the name %s and the expected season', (date, name, season) => {
    expect(dayGroup(date)).toEqual({ kind: 'named', name, season });
  });

  it.each([
    ['20261228', 'christmas-week', 'weekday'],
    ['20281230', 'christmas-week', 'saturday'],
    ['20261227', 'christmas-week', 'sunday'],
    ['20261223', 'ordinary', 'weekday'],
    ['20261219', 'ordinary', 'saturday'],
    ['20270103', 'ordinary', 'sunday'],
  ])('groups %s as %s %s', (date, kind, day) => {
    expect(dayGroup(date)).toEqual(kind === 'ordinary'
      ? { kind, day }
      : { kind, day, season: Number(date.slice(0, 4)) });
  });

  it('compares ordinary days of the same weekday kind', () => {
    expect(isPastSeasonMatch(dayGroup('20261223'), dayGroup('20261222'))).toBe(true);
    expect(isPastSeasonMatch(dayGroup('20261223'), dayGroup('20261219'))).toBe(false);
    expect(isPastSeasonMatch(dayGroup('20261223'), dayGroup('20261228'))).toBe(false);
  });

  it('keeps December 29 and January 2 out of earlier dates in their own season', () => {
    expect(comparableKey(dayGroup('20261229'))).toBe(comparableKey(dayGroup('20261228')));
    expect(isPastSeasonMatch(dayGroup('20261229'), dayGroup('20261228'))).toBe(false);
    expect(dayGroup('20270102')).toEqual({ kind: 'named', name: 'day-after-new-years', season: 2026 });
    expect(isPastSeasonMatch(dayGroup('20270102'), dayGroup('20261231'))).toBe(false);
  });

  it('matches January 2 with the same named day in a past season', () => {
    const today = dayGroup('20280102');
    const season2027 = ['20271226', '20271231', '20280101', '20280102'].map(dayGroup);
    expect(today).toEqual({ kind: 'named', name: 'day-after-new-years', season: 2027 });
    expect(season2027.some((other) => isPastSeasonMatch(today, other))).toBe(false);
    expect(isPastSeasonMatch(today, dayGroup('20270102'))).toBe(true);
    expect(isPastSeasonMatch(today, dayGroup('20261227'))).toBe(false);
    expect(isPastSeasonMatch(dayGroup('20270102'), today)).toBe(false);
  });

  it('matches an unnamed Christmas-week Sunday with the same kind in a past season', () => {
    const today = dayGroup('20291230');
    expect(isPastSeasonMatch(today, dayGroup('20261227'))).toBe(true);
    expect(isPastSeasonMatch(today, dayGroup('20281230'))).toBe(false);
    expect(isPastSeasonMatch(today, dayGroup('20270103'))).toBe(false);
  });

  it('uses the trip service date for an overnight arrival and Eastern local date otherwise', () => {
    const overnight = Date.parse('2026-12-27T06:10:00Z'); // Sunday at 1:10 AM Eastern
    expect(serviceDateOf(overnight, '20261226')).toBe('20261226');
    expect(serviceDateOf(overnight)).toBe('20261227');
    expect(serviceDateOf(Date.parse('2026-12-27T02:00:00Z'))).toBe('20261226'); // Saturday at 9 PM
  });
});
