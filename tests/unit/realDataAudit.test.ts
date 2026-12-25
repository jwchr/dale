// Plants each mistake the real-data check (tests/real) was written for, on made-up schedules, and shows it is caught.
import { expect, it } from 'vitest';
import { CORRIDOR_LINES } from '../../src/domain/corridor';
import type { Dataset } from '../../src/domain/types';
import { countedDays, covers, dayTypeProblems, garageLeftBehind, hiddenBusProblems, historyProblems, holidayTableProblems, missingTables, sameService, stuckJobProblems } from '../real/audit';
import { HOLIDAY_TABLES, type HolidayTable } from '../real/holidayTables';
import { nyDataset, nyTrip } from '../helpers/nyNow';

const XMAS = '20261225', EVE = '20261224';
const GARAGES = ['ONE', 'TWO', 'THREE', 'FOUR'];
/** Four garages, each with weekday buses on the 165 and Sunday buses on the 164 and 165; all on Sunday service at Christmas. */
function schedule(change?: (ds: Dataset) => void): Dataset {
  const trips = GARAGES.flatMap((g, i) => [
    ...[0, 7, 14].map((n) => ({ ...nyTrip(`${g}-wk-${n}`, [i * 60 + n, i * 60 + n + 5, i * 60 + n + 30]), serviceId: `${g}-WeekDay` })),
    { ...nyTrip(`${g}-sun`, [i * 60 + 3, i * 60 + 8, i * 60 + 33]), serviceId: `${g}-Sunday` },
    { ...nyTrip(`${g}-sun-x`, [i * 60 + 4, i * 60 + 34], 'express'), serviceId: `${g}-Sunday` },
    { ...nyTrip(`${g}-eve`, [i * 60 + 6, i * 60 + 11, i * 60 + 36]), serviceId: `${g}-XME` },
  ]);
  const ds = nyDataset(2, trips);
  const cal = (on: number[], added: string[] = [], removed: string[] = []): Dataset['calendars'][string] =>
    ({ days: [0, 1, 2, 3, 4, 5, 6].map((d) => on.includes(d)) as Dataset['calendars'][string]['days'], start: '20261201', end: '20270131', added, removed });
  ds.calendars = Object.fromEntries(GARAGES.flatMap((g) => [
    [`${g}-WeekDay`, cal([0, 1, 2, 3, 4], [], [EVE, XMAS])], [`${g}-Sunday`, cal([6], [XMAS])], [`${g}-XME`, cal([], [EVE])],
  ]));
  change?.(ds);
  return ds;
}
/** Leaves garage FOUR on its weekday buses, as NJ Transit's file did with one garage at Christmas 2026. */
const leftOn = (date: string) => (ds: Dataset) => {
  ds.calendars['FOUR-WeekDay']!.removed = ds.calendars['FOUR-WeekDay']!.removed.filter((d) => d !== date);
  for (const id of ['FOUR-Sunday', 'FOUR-XME']) ds.calendars[id]!.added = ds.calendars[id]!.added.filter((d) => d !== date);
};
const others = CORRIDOR_LINES.filter((l) => l !== '165' && l !== '164').join(' ');
const table = (lines: HolidayTable['lines']): HolidayTable => ({ source: 'https://www.njtransit.com/', lines });
const sunday = table({ sunday: '164 165', none: others });

it('catches one garage left on weekday buses on Christmas Day, by the table and by the other garages', () => {
  expect(holidayTableProblems(schedule(), XMAS, sunday)).toEqual([]);
  expect(garageLeftBehind(schedule(), EVE, 3)).toEqual([]);
  const broken = schedule(leftOn(XMAS));
  expect(holidayTableProblems(broken, XMAS, sunday)).toEqual([expect.stringMatching(/20261225: .*sunday.*: 164, 165\.$/)]);
  expect(garageLeftBehind(broken, EVE, 3)).toEqual(['20261225: 3 of 4 garages leave their usual timetable but FOUR stays on it.']);
  expect(garageLeftBehind(broken, EVE, 3, { [XMAS]: sunday })).toEqual([]);
  expect(garageLeftBehind(schedule(leftOn(EVE)), EVE, 3)).toEqual(['20261224: 3 of 4 garages leave their usual timetable but FOUR stays on it.']);
});

it('catches a line that runs when the table says none, is missing when it should run, or has no row', () => {
  expect(holidayTableProblems(schedule(), XMAS, table({ sunday: '165', none: `164 ${others}` }))).toEqual([expect.stringContaining('none service, Dale shows something else: 164.')]);
  expect(holidayTableProblems(schedule(), XMAS, table({ sunday: `164 165 109`, none: others.replace('109 ', '') }))).toEqual([expect.stringContaining('sunday service, Dale shows something else: 109.')]);
  expect(holidayTableProblems(schedule(), XMAS, table({ sunday: '165', none: others }))).toEqual([expect.stringContaining('not typed in for 164.')]);
  expect(holidayTableProblems(schedule(), EVE, table({ special: '165', none: `164 ${others}` }))).toEqual([]);
  expect(holidayTableProblems(schedule((ds) => GARAGES.forEach((g) => { ds.calendars[`${g}-WeekDay`]!.removed = []; ds.calendars[`${g}-XME`]!.added = []; })), EVE, table({ special: '165', none: `164 ${others}` })))
    .toEqual([expect.stringContaining('special service, Dale shows something else: 165.')]);
});

it('compares only with days the schedule reaches, before or after the holiday', () => {
  const ends = (start: string, end: string) => schedule((ds) => { for (const c of Object.values(ds.calendars)) if (c.start <= c.end) { c.start = start; c.end = end; } });
  // Ends on the holiday: the Sundays before it are the ones to compare with.
  expect(holidayTableProblems(ends('20261201', XMAS), XMAS, sunday)).toEqual([]);
  expect(holidayTableProblems(ends(XMAS, '20261228'), XMAS, sunday)).toEqual([]);
  // No Sunday at all: it says so instead of calling the buses wrong.
  expect(holidayTableProblems(ends('20261223', XMAS), XMAS, sunday)).toEqual(['20261225: the schedule has no ordinary sunday to compare with.']);
});

it('allows a tenth of a line\'s trips to differ and no more', () => {
  const day = Array.from({ length: 20 }, (_, i) => `0 ${i}`);
  expect(sameService(day, [...day.slice(2), '0 90', '0 91'])).toBe(true);
  expect(sameService(day, [...day.slice(3), '0 90', '0 91', '0 92'])).toBe(false);
  expect(sameService(day, [...day, '0 1', '0 1', '0 1'])).toBe(false);
  expect(sameService([], ['0 1'])).toBe(false);
});

it('catches buses filed under the wrong kind of day', () => {
  expect(dayTypeProblems(schedule(), EVE, 8, { [XMAS]: sunday })).toEqual([]);
  // Christmas on weekday calendars asks for weekday history.
  expect(dayTypeProblems(schedule(leftOn(XMAS)), EVE, 8, { [XMAS]: sunday })).toEqual(['20261225: 3 of 9 sunday buses are filed as something else: 165.']);
  // The old mistake: a table naming another kind of day than the one Dale files the buses under.
  expect(dayTypeProblems(schedule(), EVE, 8, { [XMAS]: table({ saturday: '164 165', none: others }) })).toEqual(['20261225: 8 of 8 saturday buses are filed as something else: 164, 165.']);
  expect(dayTypeProblems(schedule(), EVE, 8, {})).toEqual([]);
});

it('judges each line by its own row when one day mixes kinds of service', () => {
  const eve = { [EVE]: table({ sunday: '165', special: '164', none: others }) };
  expect(dayTypeProblems(schedule(), EVE, 1, eve)).toEqual(['20261224: 4 of 4 sunday buses are filed as something else: 165.']);
  expect(dayTypeProblems(schedule(), EVE, 1, eve, ['20261224 165'])).toEqual([]);
  expect(dayTypeProblems(schedule(), EVE, 1, eve, ['20261231 165', '20261224 164'])).toHaveLength(1);
});

it('knows how far a schedule reaches, also when only single added dates cover a day', () => {
  const ds = schedule();
  expect([covers(ds, '20261130'), covers(ds, '20261201'), covers(ds, '20270131'), covers(ds, '20270201')]).toEqual([false, true, true, false]);
  const datesOnly = schedule((d) => { d.calendars = { X: { days: [false, false, false, false, false, false, false], start: '99999999', end: '00000000', added: [EVE, XMAS], removed: [] } }; });
  expect([covers(datesOnly, '20261223'), covers(datesOnly, EVE), covers(datesOnly, XMAS), covers(datesOnly, '20261226')]).toEqual([false, true, true, false]);
  expect(covers(schedule((d) => { d.calendars = {}; }), EVE)).toBe(false);
});

it('asks for a holiday\'s table a week ahead', () => {
  expect(missingTables({}, '20261218')).toEqual([expect.stringMatching(/^20261225 is a holiday/)]);
  expect(missingTables({}, '20261217')).toEqual([]);
  expect(missingTables({ [XMAS]: sunday }, '20261220')).toEqual([]);
});

it('catches "not enough trips" on lines counted long enough, and accepts it on newer ones', () => {
  const answers = (line: string, ready: number, empty: number) => Array.from({ length: ready + empty }, (_, i) => ({ line, dayType: 'sunday' as const, ready: i < ready }));
  expect(countedDays('165', 'sunday', XMAS)).toBe(7);
  expect(countedDays('190', 'sunday', XMAS)).toBe(2);
  expect(historyProblems(answers('165', 1, 5), XMAS)).toEqual(['5 of 6 sunday buses counted since 20261108 say "not enough trips".']);
  expect(historyProblems(answers('165', 3, 3), XMAS)).toEqual([]);
  expect(historyProblems(answers('190', 0, 6), XMAS)).toEqual([]);
});

it('catches buses that vanish from Dale while NJ Transit still has them', () => {
  const fleet = ['164', '164', '164', '165', '165', '165T', '190', '192', '139', '139'];
  expect(hiddenBusProblems(fleet, ['164', '164E', '164', '165', '165', '165', '190', '192'])).toEqual([]);
  expect(hiddenBusProblems(fleet, ['165', '165', '165', '190', '192'])).toEqual([
    "NJ Transit's all-bus feed has 8 buses on Dale's lines; Dale's trip screens show 5 of them.",
    'NJ Transit has 3 or more buses out on 164 and Dale shows none.']);
  expect(hiddenBusProblems(['165', '165'], [])).toEqual([]);
});

it('has a complete, readable table for every holiday typed in', () => {
  for (const [date, { source, lines }] of Object.entries(HOLIDAY_TABLES)) {
    expect(date).toMatch(/^20\d{6}$/);
    expect(new URL(source).hostname).toBe('www.njtransit.com');
    expect(Object.values(lines).flatMap((l) => l!.split(' ')).sort()).toEqual([...CORRIDOR_LINES].sort());
  }
});

it('catches a job that stopped without an error', () => {
  const now = Date.parse('2026-12-26T13:07:00Z'), hour = 3_600_000;
  const health = (saved: number, finished: number, pendingDate: string | null) =>
    ({ collection: { lastSuccessAt: now - saved * hour }, transitTrouble: { lastSuccessAt: now - finished * hour, pendingDate } });
  expect(stuckJobProblems(health(0.01, 20, '2026-12-25'), now)).toEqual([]);
  expect(stuckJobProblems(health(0.01, 20, null), now)).toEqual([]);
  // Three days behind and still finishing days is catching up, not stuck.
  expect(stuckJobProblems(health(0.01, 5, '2026-12-22'), now)).toEqual([]);
  expect(stuckJobProblems(health(0.01, 37, '2026-12-23'), now)).toEqual(['Stats has not finished a day for 37 hours.']);
  expect(stuckJobProblems(health(0.01, 5, '2026-12-20'), now)).toEqual(['Stats is still working on 2026-12-20.']);
  expect(stuckJobProblems(health(2, 20, null), now)).toEqual(['Dale has not saved a bus answer in 120 minutes.']);
  expect(stuckJobProblems({}, now)).toEqual(['Dale has no saved bus answer.', 'Stats has not finished a day yet.']);
});
