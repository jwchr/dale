// Plants each mistake the real-data check (tests/real) was written for, on made-up schedules, and shows it is caught.
import { expect, it } from 'vitest';
import { CORRIDOR_LINES } from '../../src/domain/corridor';
import type { Dataset } from '../../src/domain/types';
import { agencyGaps, catchingUp, countedDays, covers, dayTypeProblems, emptyAnswerProblems, garageLeftBehind, hiddenBusProblems, historyProblems, holidayTableProblems, limitProblems, lostGateProblems, missingTables, plusExtras, sameService, stuckJobProblems, terminalProblems, timetableRoom, tooEarlyProblems, type LimitHealth } from '../real/audit';
import { HOLIDAY_TABLES, type HolidayTable } from '../real/holidayTables';
import { nyAt, nyDataset, nyTrip } from '../helpers/nyNow';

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

it('takes a holiday that is an ordinary day plus a few buses, and not one with a trip gone', () => {
  const day = Array.from({ length: 70 }, (_, i) => `0 ${i}`), extra = (n: number) => Array.from({ length: n }, (_, i) => `1 ${i}`);
  expect(sameService(day, [...day, ...extra(8)])).toBe(false);
  expect(plusExtras(day, [...day, ...extra(8)])).toBe(true);
  expect(plusExtras(day, [...day, ...extra(11)])).toBe(false);
  expect(plusExtras(day, [...day.slice(1), ...extra(8)])).toBe(false);
  expect(plusExtras([...day, '0 1'], [...day, ...extra(8)])).toBe(false);
  const hundred = Array.from({ length: 100 }, (_, i) => `0 ${i}`);
  expect(plusExtras(hundred, [...hundred, ...extra(15)])).toBe(true);
  expect(plusExtras(hundred, [...hundred, ...extra(16)])).toBe(false);
  expect(plusExtras([], extra(1))).toBe(false);
});

it('compares a holiday with the weekend beside it when NJ Transit changes its timetable a week later', () => {
  // From December 28 on every Sunday bus leaves 20 minutes later; the Sunday beside Christmas still has the old times.
  const changed = (wrong?: (ds: Dataset) => void) => schedule((ds) => {
    for (const g of GARAGES) {
      const late = ds.trips.filter((t) => t.serviceId === `${g}-Sunday`).map((t) => ({ ...t, id: `${t.id}-new`, serviceId: `${g}-NewSunday`, times: t.times.map((s) => s + 1200) }));
      ds.trips.push(...late);
      ds.calendars[`${g}-NewSunday`] = { ...ds.calendars[`${g}-Sunday`]!, start: '20261228', added: [] };
      ds.calendars[`${g}-Sunday`] = { ...ds.calendars[`${g}-Sunday`]!, start: '20261225', end: '20261227' };
    }
    wrong?.(ds);
  });
  expect(holidayTableProblems(changed(), XMAS, sunday)).toEqual([]);
  expect(holidayTableProblems(changed(leftOn(XMAS)), XMAS, sunday)).toEqual([expect.stringMatching(/sunday.*: 164, 165\.$/)]);
});

it('warns before NJ Transit\'s timetable is too big for the server', () => {
  expect(timetableRoom(12_184_443)).toEqual([]);
  expect(timetableRoom(12_800_000)).toEqual(["NJ Transit's timetable: 80% of the size the server can take."]);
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

it('never calls an empty answer fine while the timetable has buses out', () => {
  // 25 trips out at 7:00 AM, and 200 that finished before 6:30.
  const ds = nyDataset(2, [...Array.from({ length: 25 }, (_, i) => nyTrip(`out-${i}`, [-i, 5, 30])), ...Array.from({ length: 200 }, (_, i) => nyTrip(`gone-${i}`, [-200, -190, -60]))]);
  expect(emptyAnswerProblems(ds, nyAt(0), { fleet: 0, shown: 0 })).toEqual([
    "The timetable has 25 buses out on Dale's lines and the live map's feed has none.",
    "The timetable has 25 buses out on Dale's lines and Dale's trip screens show none."]);
  expect(emptyAnswerProblems(ds, nyAt(0), { earlier: 0 })).toEqual(['200 buses have finished their trips today and Earlier buses lists none.']);
  expect(emptyAnswerProblems(ds, nyAt(0), { fleet: 18, shown: 17, earlier: 3 })).toEqual([]);
  // At 3 AM an empty answer is right.
  expect(emptyAnswerProblems(ds, nyAt(-240), { fleet: 0, shown: 0, earlier: 0 })).toEqual([]);
});

it('catches Port Authority times that stopped coming', () => {
  // 200 trips into the terminal every day; it is Friday, 7 AM.
  const ds = nyDataset(2, Array.from({ length: 200 }, (_, i) => nyTrip(`in-${i}`, [-200, -190, -60]))), day = (n: number) => ({ 20261202: 150, ...(n ? { 20261203: n } : {}) });
  const check = (timed: Record<string, number> | undefined, now: number, since = '20261203') => terminalProblems(ds, timed, now, since);
  expect(check(day(139), nyAt(0))).toEqual(['Only 139 of 200 trips into Port Authority were timed there on 20261203.']);
  expect(check(day(0), nyAt(0))).toEqual(['Only 0 of 200 trips into Port Authority were timed there on 20261203.']);
  expect(check(day(140), nyAt(0))).toEqual([]);
  // The day it began is a part of one, also when earlier days were filled in later; before 6 AM the night's last buses are still coming; weekends and holidays have fewer.
  expect(check(day(5), nyAt(0), '20261204')).toEqual([]);
  expect(check(undefined, nyAt(0))).toEqual(['Only 0 of 200 trips into Port Authority were timed there on 20261203.']);
  expect(check(day(5), nyAt(-90))).toEqual([]);
  expect(check({ 20261203: 150, 20261205: 5 }, nyAt(2 * 24 * 60))).toEqual([]);
  const xmas = { 20261224: 150, 20261225: 5 };
  expect(check(xmas, nyAt(22 * 24 * 60))).toEqual([]);
});

it('catches a bus listed as gone long before its time, but not a prediction or a slightly early bus', () => {
  const time = (minutesLate: number | null, kind = 'gps-estimate') => ({ evidence: { kind, minutesLate } });
  const fine = [{ stop: time(-4), portAuthority: time(-45) }, { stop: time(-170, 'prediction'), portAuthority: null }, { stop: time(null), portAuthority: { evidence: null } }];
  expect(tooEarlyProblems([{ line: '165', items: fine }])).toEqual([]);
  expect(tooEarlyProblems([{ line: '165', items: fine }, { line: '190', items: [{ stop: time(2), portAuthority: time(-170) }] }]))
    .toEqual(['Dale lists a bus as gone more than 45 minutes before its time on 190.']);
});

it('catches posted gates the app leaves out, except for a garage NJ Transit names wrongly that day', () => {
  const ds = nyDataset(1, [nyTrip('a', [0, 5, 30]), { ...nyTrip('b', [1, 6, 31]), serviceId: 'ORADELL-614-WeekDay' }]);
  const posted = [`a@${XMAS}`, `b@${XMAS}`];
  expect(lostGateProblems(ds, posted, posted)).toEqual([]);
  expect(lostGateProblems(ds, posted, [`a@${XMAS}`])).toEqual([]);
  expect(lostGateProblems(ds, posted, [])).toEqual(['Dale leaves out 1 of 2 gates NJ Transit has posted (165).']);
  expect(lostGateProblems(ds, [`b@${EVE}`], [])).toHaveLength(1);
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
  const health = (saved: number, finished: number, lastCompletedDate: string) =>
    ({ collection: { lastSuccessAt: now - saved * hour }, transitTrouble: { lastSuccessAt: now - finished * hour }, running: { lastCompletedDate } });
  expect(stuckJobProblems(health(0.01, 20, '2026-12-24'), now)).toEqual([]);
  // Three days behind and still finishing days is catching up, not stuck.
  expect(stuckJobProblems(health(0.01, 5, '2026-12-21'), now)).toEqual([]);
  expect(stuckJobProblems(health(0.01, 37, '2026-12-22'), now)).toEqual(['Stats has not finished a day for 37 hours.']);
  expect(stuckJobProblems(health(0.01, 5, '2026-12-19'), now)).toEqual(['The newest finished Stats day is 2026-12-19.']);
  expect(stuckJobProblems(health(2, 20, '2026-12-24'), now)).toEqual(['Dale has not saved a bus answer in 120 minutes.']);
  expect(stuckJobProblems({}, now)).toEqual(['Dale has no saved bus answer.', 'Stats has not finished a day yet.']);
});

const NOW = Date.parse('2026-12-25T12:00:00Z');
const healthy = () => ({
    gates: { enabled: true, routes: [{ state: 'ready' }] },
    collection: { dataChecks: { flags: [] as string[] }, reason: 'collecting', bytes: 104, byteLimit: 400, databaseBytes: 262, databaseByteLimit: 2000, reservedWrites: 68, dailyWriteReservationLimit: 1000, rawArchive: { hoursUTC: [{}], reason: 'ready', missing: 110, stuck: 0 },
      archive: { reason: 'ready', reservedBytes: 75, rawByteLimit: 498, classAReserved32Days: 1_812, rawClassALimit32Days: 2_850,
        classBReserved32Days: 3_014, rawClassBLimit32Days: 8_850 } },
    arrivalConfidence: { reason: 'ready', bytes: 134, byteLimit: 400, refusedRowLimit: 0, possibleGaps: 1, failures: 0 },
    transitTrouble: { reason: 'ready', coverage: { polls: 2787, predictionOmissions: 0, status: 'complete', archiveGaps: 0 } },
    trainLateness: { countedDays: 30 } });
it('says when a limit is nearly used up or has already dropped something', () => {
  expect(limitProblems(healthy(), NOW)).toEqual([]);
  const with_ = (change: (h: ReturnType<typeof healthy>) => void) => { const h = healthy(); change(h); return limitProblems(h, NOW); };
  expect(with_((h) => { h.arrivalConfidence.bytes = 319; })).toEqual([]);
  expect(with_((h) => { h.arrivalConfidence.bytes = 320; })).toEqual(['Arrival history: 80% of the limit is used.']);
  expect(with_((h) => { h.collection.bytes = 400; })).toEqual(['Bus answers waiting to be archived: 100% of the limit is used.']);
  expect(with_((h) => { h.collection.databaseBytes = 1700; })).toEqual(['The server database: 85% of the limit is used.']);
  expect(with_((h) => { h.collection.archive.reservedBytes = 450; })).toEqual(['The private archive: 90% of the limit is used.']);
  expect(with_((h) => { h.collection.archive.classAReserved32Days = 2_800; })).toEqual(['Archive writes over 32 days: 98% of the limit is used.']);
  expect(with_((h) => { h.collection.archive.classBReserved32Days = 8_000; })).toEqual(['Archive reads over 32 days: 90% of the limit is used.']);
  expect(with_((h) => { h.collection.reservedWrites = 800; })).toEqual(['Database writes today: 80% of the limit is used.']);
  expect(with_((h) => { h.collection.reason = 'payload-limit'; })).toEqual(['Saving bus answers stopped at a limit: the newest answer was too large.']);
  expect(with_((h) => { h.collection.reason = 'storage-limit'; })).toEqual(['Saving bus answers stopped at a limit: its space is full.']);
  expect(with_((h) => { h.collection.reason = 'quota-paused'; })).toEqual(['Saving bus answers stopped at a limit: the day\'s database writes ran out.']);
  for (const reason of ['step-limit', 'sql-budget', 'r2-budget', 'context-limit'])
    expect(with_((h) => { h.transitTrouble.reason = reason; })).toEqual([expect.stringMatching(/^Stats stopped at a limit: [a-z', ]+ (ran out|size limit)\.$/)]);
  for (const reason of ['free-storage-budget', 'free-operation-budget', 'sql-write-budget'])
    expect(with_((h) => { h.collection.rawArchive.reason = reason; })).toEqual([expect.stringMatching(/^The raw archive stopped at a limit: .+ (full|ran out)\.$/)]);
  expect(with_((h) => { h.arrivalConfidence.reason = 'write-budget'; })).toEqual(['Arrival history stopped at a limit: the day\'s database writes ran out.']);
  expect(with_((h) => { h.collection.archive.reason = 'new-limit'; })).toEqual(['The archive of tidy copies stopped at a limit: new-limit.']);
  // NJ Transit's own feed being down is not a limit.
  expect(with_((h) => { h.collection.reason = 'feed-gap'; })).toEqual([]);
  expect(with_((h) => { h.collection.rawArchive.missing = 112; })).toEqual(['2 raw answers were lost for good since the backups went live.']);
  const savedAt = (lastSavedAt: number | null) => with_((h) => { Object.assign(h.collection.rawArchive, { lastSavedAt }); });
  expect(savedAt(NOW - 9 * 60_000)).toEqual([]);
  expect(savedAt(NOW - 10 * 60_000)).toEqual(['The raw archive saved nothing in the last 10 minutes.']);
  expect(savedAt(null)).toEqual(['The raw archive saved nothing in the last 10 minutes.']);
  for (const hoursUTC of [[], undefined]) expect(with_((h) => { Object.assign(h.collection.rawArchive, { hoursUTC }); }))
    .toEqual(['The list of saved hours is empty, so Settings cannot show what Dale records.']);
  expect(with_((h) => { h.collection.rawArchive.stuck = 3; })).toEqual(['3 raw answers are stuck and not archived.']);
  expect(with_((h) => { h.arrivalConfidence.refusedRowLimit = 4; })).toEqual(['4 arrival history updates were refused for space.']);
  const days = (d: object) => with_((h) => { Object.assign(h.arrivalConfidence, { days: { refusedRowLimit: 0, unreadableRows: 0, incompleteDates: 0, noteFailures: 0, ...d } }); });
  expect(days({})).toEqual([]);
  expect(days({ refusedRowLimit: 4 })).toEqual(['4 arrivals did not fit in the history by day.']);
  expect(days({ unreadableRows: 2 })).toEqual(['The history by day met an unreadable row 2 times.']);
  expect(days({ noteFailures: 3 })).toEqual(['Noting the schedule in the history by day failed 3 times.']);
  expect(with_((h) => { Object.assign(h.arrivalConfidence, { leftOutDates: 3, unknownDates: 0 }); })).toEqual([]);
  expect(with_((h) => { Object.assign(h.arrivalConfidence, { leftOutDates: 3, unknownDates: 2 }); })[0]).toMatch(/weather that day is not known: 2\./);
  expect(days({ incompleteDates: 1 })).toEqual(['Dates in the history by day missing part of their schedule: 1.']);
  expect(with_((h) => { h.transitTrouble.reason = 'storage-limit'; })).toEqual(['Stats stopped at a limit: its space is full.']);
  expect(with_((h) => { h.transitTrouble.coverage.predictionOmissions = 1914; }))
    .toEqual(['NJ Transit\'s predictions did not fit in 1914 of 2787 tidy copies on the last day Stats finished. The original answers have them.']);
  const statsRoom = (scratch: object) => with_((h) => { Object.assign(h.transitTrouble, { scratch }); });
  expect(statsRoom({ peakBytes: 12_700_000, byteLimit: 16_000_000 })).toEqual([]);
  expect(statsRoom({ peakBytes: 12_800_000, byteLimit: 16_000_000 })).toEqual(['Stats\' working space: 80% of the limit is used.']);
  expect(statsRoom({})).toEqual(['Stats\' working space: the server did not say how much is used.']);
  const skipped = (date: string, reason: string, more: object = {}, ghostPendingDate: string | null | undefined = null) =>
    with_((h) => { Object.assign(h.transitTrouble, { ghostDaysSkipped: [{ date, reason, ...more }], ghostPendingDate }); });
  expect(skipped('2026-12-18', 'storage-limit', { retriedAt: NOW - 9 * 3_600_000 })).toEqual(['The ghost-bus count for 2026-12-18 was given up: its space was full.']);
  expect(skipped('2026-12-24', 'archive-timeout')).toEqual(['The ghost-bus count for 2026-12-24 was given up: reading the archive took too long.']);
  expect(skipped('2026-12-24', 'boards-expired')).toEqual(['The ghost-bus count for 2026-12-24 was given up: the gate boards it needs were no longer kept.']);
  expect(skipped('2026-12-24', 'archive-errors')).toEqual(['The ghost-bus count for 2026-12-24 was given up: the archive kept failing.']);
  expect(skipped('2026-12-24', 'archive-errors', { at: NOW - 3_600_000, againAt: NOW + 3_600_000 })).toEqual(['The ghost-bus count for 2026-12-24 is still missing: '
    + 'the archive kept failing. Dale tries it again from the saved originals.']);
  expect(skipped('2026-12-24', 'rollup-invalid')).toHaveLength(1);
  // A count that stops at a limit holds up the next day's, which is then skipped under this reason and not the limit's.
  expect(skipped('2026-12-24', 'prior-rollup-pending', { at: NOW - 3_600_000 })).toEqual(['The ghost-bus count for 2026-12-24 is still missing: '
    + 'the count for the day before was still unfinished. Dale tries it again from the saved originals.']);
  // The server live before the second try existed must not promise one.
  const old = with_((h) => { Object.assign(h.transitTrouble, { ghostDaysSkipped: [{ date: '2026-12-24', reason: 'storage-limit' }] }); });
  expect(old).toEqual(['The ghost-bus count for 2026-12-24 was given up: its space was full.']);
  // An old day is reported for a week from when it was given up, not from the day it counts.
  expect(skipped('2026-12-08', 'archive-timeout', { at: NOW - 3_600_000 })).toEqual(['The ghost-bus count for 2026-12-08 was given up: reading the archive took too long.']);
  expect(skipped('2026-12-08', 'archive-timeout', { at: NOW - 8 * 86_400_000 })).toEqual([]);
  // While its recount runs, it is not given up.
  expect(with_((h) => { Object.assign(h.transitTrouble, { ghostPendingDate: null, ghostOldDate: '2026-12-18',
    ghostDaysSkipped: [{ date: '2026-12-18', reason: 'storage-limit', retriedAt: NOW, at: NOW - 3_600_000 }] }); })).toEqual([]);
  const dropped = (at: number) => with_((h) => { Object.assign(h.transitTrouble, { ghostRecountsDropped: [{ date: '2026-12-02', reason: 'boards-expired', at }] }); });
  expect(dropped(NOW - 3_600_000)).toEqual(['The better ghost-bus recount for 2026-12-02 was given up: the gate boards it needs were no longer kept. Its first count stays.']);
  expect(dropped(NOW - 8 * 86_400_000)).toEqual([]);
  const again_ = (more: object) => with_((h) => { Object.assign(h.transitTrouble, { ghostRecountsDropped: [{ date: '2026-12-02', reason: 'archive-errors', at: NOW, ...more }] }); });
  expect(again_({ againAt: NOW + 3_600_000 })).toEqual(['The better ghost-bus recount for 2026-12-02 was given up: the archive kept failing. '
    + 'Its first count stays, and Dale tries the recount again.']);
  const recounting = (days: number) => with_((h) => { Object.assign(h.transitTrouble, { ghostOldDate: '2026-12-02', ghostOldSince: NOW - days * 86_400_000,
    ghostRecountsDropped: [{ date: '2026-12-02', reason: 'archive-errors', at: NOW }] }); });
  expect(recounting(2)).toEqual([]);
  expect(recounting(4)).toEqual(['The ghost-bus recount for 2026-12-02 is still unfinished after 3 days, and older days wait behind it.']);
  // Being counted again right now, however old the day is, until the second try itself takes too long.
  const again = (hours: number) => skipped('2026-12-18', 'prior-rollup-pending', { retriedAt: NOW - hours * 3_600_000 }, '2026-12-18');
  expect(again(23)).toEqual([]);
  expect(again(25)).toEqual(['The ghost-bus count for 2026-12-18 is still unfinished, and later days wait behind it.']);
  const unfinished = (ghostPendingDate: string | null) => with_((h) => { Object.assign(h.transitTrouble, { ghostPendingDate }); });
  expect(unfinished('2026-12-07')).toEqual(['The ghost-bus count for 2026-12-07 is still unfinished, and later days wait behind it.']);
  expect(unfinished('2026-12-24')).toEqual([]);
  expect(unfinished(null)).toEqual([]);
  // Too old to act on.
  expect(skipped('2026-12-16', 'archive-timeout')).toEqual([]);
  // An answer without these fields is a problem of its own, never a pass.
  expect(limitProblems({}, NOW)).toHaveLength(22);
});

it('names no-answer and unreadable feeds and ignores agency quality warnings', () => {
  const health = healthy();
  health.collection.dataChecks.flags = ['feed-no-answer:getTripUpdates', 'feed-unreadable:getVehiclePositions',
    'busdv-repeats', 'river-line-low', 'feed-empty:getAlerts', 'feed-unchanged:getVehiclePositions'];
  expect(limitProblems(health, NOW)).toEqual(['getTripUpdates did not answer.', 'getVehiclePositions gave an unreadable answer.']);
});

it('checks both coverage and archive gaps on the last finished Stats day', () => {
  const health = healthy();
  Object.assign(health.transitTrouble.coverage, { status: 'partial', archiveGaps: 2 });
  expect(limitProblems(health, NOW)).toEqual([
    'Stats has incomplete coverage for its last finished day.', 'Stats hit 2 archive gaps on its last finished day.',
  ]);
  health.transitTrouble.coverage.status = 'complete';
  expect(limitProblems(health, NOW)).toEqual(['Stats hit 2 archive gaps on its last finished day.']);
});

it('warns at exactly 80 percent of every reported Stats allowance, with 79 percent and older budgets quiet', () => {
  const values = (n: number) => ({ steps: n, sqlWritesReserved: n, classAReserved: n, classBReserved: n });
  const health = (n: number, limits?: ReturnType<typeof values>): LimitHealth => {
    const base = healthy();
    return { ...base, transitTrouble: { ...base.transitTrouble, budget: { ...values(n), limits } } };
  };
  expect(limitProblems(health(80), NOW)).toEqual([]);
  expect(limitProblems(health(79, values(100)), NOW)).toEqual([]);
  expect(limitProblems(health(80, values(100)), NOW)).toEqual([
    'Stats’ daily step allowance: 80% of the limit is used.',
    'Stats’ daily database write allowance: 80% of the limit is used.',
    'Stats’ daily archive listing and write allowance: 80% of the limit is used.',
    'Stats’ daily archive read allowance: 80% of the limit is used.',
  ]);
});

it('reports new arrival-history gaps, counted failures and an active error independently', () => {
  const health = healthy();
  expect(limitProblems(health, NOW)).toEqual([]);
  Object.assign(health.arrivalConfidence, { possibleGaps: 2, failures: 3, reason: 'error' });
  expect(limitProblems(health, NOW)).toEqual([
    'Arrival history has 2 possible gaps, up from the one known gap.',
    'Arrival history failed 3 times.', 'Arrival history stopped with an error.',
  ]);
});

it('reports quota-paused routes independently of readiness and allows unavailable lines beside a ready one', () => {
  const health = healthy();
  health.gates.routes.push({ state: 'unavailable' });
  expect(limitProblems(health, NOW)).toEqual([]);
  health.gates.routes.push({ state: 'quota-paused' });
  expect(limitProblems(health, NOW)).toEqual(['Live gates stopped at the request allowance for 1 route(s).']);
  health.gates.routes = [{ state: 'empty' }, { state: 'stale' }, { state: 'unavailable' }];
  expect(limitProblems(health, NOW)).toEqual(['Live gates are on, but no route is ready.']);
  health.gates.enabled = false;
  expect(limitProblems(health, NOW)).toEqual([]);
});

it('reports cuts on the status, board, readings and fleet answers', () => {
  const health: LimitHealth = { ...healthy(), status: { updateDiagnostics: { trimmedUpdates: 7 } },
    pabtGates: { truncated: true }, latest: { sources: [{ omitted: 3 }, {}, { omitted: 2 }] }, fleet: { omitted: 2 } };
  expect(limitProblems(health, NOW)).toEqual([
    'Dale left 7 trip updates out of its latest live answer because it was too large.',
    'Dale left rows out of the Port Authority gate board because it was too large.',
    'Dale left 5 readings out of its latest data answer because it was too large.',
    'Dale left 2 bus or train positions out of the live map answer at a row limit.',
  ]);
  expect(limitProblems({ ...healthy(), status: {}, pabtGates: { truncated: false }, latest: { sources: [{}] }, fleet: { omitted: 0 } }, NOW)).toEqual([]);
});

it('retains stops from before UTC midnight for 24 hours and ignores older servers, old events and future events', () => {
  const at = NOW - 23 * 3_600_000, health = healthy();
  const events = (time: number): LimitHealth['limits'] => ({
    lastBoardIndexFailureAt: time, droppedBatches: { count: 2, lastAt: time },
    earlierBuses: { lastRefusal: { reason: 'write-budget', at: time }, lastSuccessAt: time + 10 },
    roadTimes: { lastRefusal: { reason: 'daily-cap', at: time } },
    lastLimit: { job: 'transit-trouble', reason: 'step-limit', at: time },
  });
  expect(limitProblems({ ...health, limits: events(at) }, NOW)).toEqual([
    'Dale read a terminal’s departure board late, or could not use one, in the last 24 hours, so that day’s missing-bus count may be partial.',
    'Dale has left bus records out of 2 saved polls because a batch was too large, most recently in the last 24 hours.',
    "Earlier buses could not save all its data in the last 24 hours because the day's database writes ran out. It saved data again afterward.",
    'Road times stopped at Dale’s daily request allowance in the last 24 hours.',
    'Stats hit a limit in the last 24 hours because its work allowance for the day ran out.',
  ]);
  for (const t of [NOW - 24 * 3_600_000, NOW + 1]) expect(limitProblems({ ...health, limits: events(t) }, NOW)).toEqual([]);
  expect(limitProblems(health, NOW)).toEqual([]);
});

it('lists a terminal NJ Transit left unanswered for a day, without calling it a problem of Dale’s', () => {
  const at = (time: number | null | undefined): LimitHealth => ({ ...healthy(), limits: { lastBoardUnansweredAt: time } });
  expect(agencyGaps(at(NOW - 23 * 3_600_000), NOW)).toEqual(['NJ Transit gave no departure board for a terminal for over 16 minutes in the last 24 hours, though Dale kept asking, so that day’s missing-bus count may be partial.']);
  expect(limitProblems(at(NOW - 23 * 3_600_000), NOW)).toEqual([]);
  for (const time of [NOW - 24 * 3_600_000, NOW + 1, null, undefined]) expect(agencyGaps(at(time), NOW)).toEqual([]);
  expect(agencyGaps(healthy(), NOW)).toEqual([]);
});

it('says when road time limits could not be read', () => {
  const roadTimes = (unavailable?: true) => limitProblems({ ...healthy(), limits: { roadTimes: { lastRefusal: null, unavailable } } }, NOW);
  expect(roadTimes(true)).toEqual(['Dale could not read whether road times hit a limit.']);
  expect(roadTimes()).toEqual([]);
  const earth = (used: object) => limitProblems({ ...healthy(), limits: { earth: used } }, NOW);
  expect(earth({ month: 799, day: 25 })).toEqual([]);
  expect(earth({ month: 800, day: 26 })).toEqual(['800 of Google’s 1,000 free 3D openings were used in 31 days; at the limit the map shows free photos instead.', '26 of Dale’s 32 Google 3D openings a day were used in the last 24 hours.']);
  expect(earth({ unavailable: true })).toEqual(['Dale could not read how many of Google’s free 3D openings are used.']);
  const looks = (used: object) => limitProblems({ ...healthy(), limits: { roadAhead: used } }, NOW);
  expect(looks({ day: 95 })).toEqual([]);
  expect(looks({ day: 96 })).toEqual([expect.stringContaining('96 of Dale’s 120 looks a day')]);
  expect(looks({ unavailable: true })).toEqual(['Dale could not read how many looks at the live traffic are used today.']);
});

it('calls a stopped score of the estimates, and a day left out of it, a problem', () => {
  const look = (score: object | undefined, now = '2027-01-10T15:00:00Z') => limitProblems({ ...healthy(), trainLateness: { countedDays: 45 }, estimateScore: score }, Date.parse(now));
  expect(look(undefined)).toEqual([]);
  const none = { countedDays: 0, newestCountedDay: null, leftOut: [] };
  expect(look(none)).toEqual(['The nightly score of NJ Transit\'s estimates has not finished a single day.']);
  // Its first days take a night or two.
  expect(look(none, '2027-01-02T15:00:00Z')).toEqual([]);
  // 10 AM on January 10: the 9th may be scored already; the 8th has to be.
  expect(look({ newestCountedDay: '2027-01-08', leftOut: [] })).toEqual([]);
  expect(look({ newestCountedDay: '2027-01-07', leftOut: [] })).toEqual(['The nightly score of NJ Transit\'s estimates stopped after 2027-01-07.']);
  // A day left out is finished too, and is told for as long as it is news.
  expect(look({ newestCountedDay: '2027-01-07', leftOut: [{ day: '2027-01-08', reason: 'gap' }, { day: '2027-01-02', reason: 'gap' }] }))
    .toEqual(['2027-01-08 is not in the score of NJ Transit\'s estimates: Dale saved nothing for over 10 minutes while buses ran.']);
  // NJ Transit's doing, nothing lost and nothing to fix.
  expect(look({ newestCountedDay: '2027-01-07', leftOut: [{ day: '2027-01-08', reason: 'two-buses' }] })).toEqual([]);
});

it('calls a saved day of trains that is not counted a problem', () => {
  const look = (countedDays: number | undefined, now: string, newestCountedDay?: string) => {
    return limitProblems({ ...healthy(), trainLateness: { countedDays, newestCountedDay } }, Date.parse(now));
  };
  // Dec 27, 2026: 2 of the 31 days through Dec 25 were counted.
  expect(look(2, '2026-12-27T17:00:00Z')).toEqual(['Stats has counted 2 of 31 saved days of trains.']);
  expect(look(31, '2026-12-27T17:00:00Z')).toEqual([]);
  expect(look(37, '2027-01-02T17:00:00Z')).toEqual([]);
  expect(look(36, '2027-01-02T17:00:00Z')).toEqual(['Stats has counted 36 of 37 saved days of trains.']);
  // Jan 1 is counted already, and one older day is not.
  expect(look(37, '2027-01-02T17:00:00Z', '2027-01-01')).toEqual(['Stats has counted 36 of 37 saved days of trains.']);
  expect(look(38, '2027-01-02T17:00:00Z', '2027-01-01')).toEqual([]);
  expect(look(37, '2027-01-02T17:00:00Z', '2026-12-31')).toEqual([]);
  // 12:25 AM on a summer night: June 30 is due, though five hours before is still July 1.
  expect(look(217, '2027-07-02T00:25:00-04:00')).toContain('Stats has counted 217 of 218 saved days of trains.');
  expect(look(undefined, '2026-12-27T17:00:00Z')).toEqual(['The server did not say how many days of trains are counted.']);
});

it('tells old days still being recounted from a new problem, and reports a recount that stopped', () => {
  const HOUR = 3_600_000;
  type Day = { date: string; reason: string; at?: number; retriedAt?: number; againAt?: number };
  const look = (ghostDaysSkipped: Day[], more: object = {}) => {
    const base = healthy(), health = { ...base, transitTrouble: { ...base.transitTrouble, ghostPendingDate: null, ghostDaysSkipped, ...more } };
    return { problems: limitProblems(health, NOW), catchingUp: catchingUp(health, NOW) };
  };
  const waiting = (date: string) => `The ghost-bus count for ${date} is still missing: the count for the day before was still unfinished. Dale tries it again from the saved originals.`;
  const old = ['2026-12-13', '2026-12-20'].map((date) => ({ date, reason: 'prior-rollup-pending' }));
  const stopped = 'Old ghost-bus days are still missing, and Dale has not started on one in the last 24 hours.';
  // One is being counted now, so the rest wait their turn, however old they are.
  expect(look(old, { ghostOldDate: '2026-12-12', ghostOldSince: NOW - 5 * HOUR })).toEqual({ problems: [], catchingUp: [waiting('2026-12-13'), waiting('2026-12-20')] });
  // The newest day goes first, and a day begun lately shows the queue moves.
  expect(look(old, { ghostPendingDate: '2026-12-24' }).problems).toEqual([]);
  expect(look([...old, { date: '2026-12-12', reason: 'boards-expired', at: NOW - 200 * HOUR, retriedAt: NOW - 23 * HOUR }]).problems).toEqual([]);
  // Nothing begun in a day: it stopped, and the days it still owes are listed too.
  expect(look(old)).toEqual({ problems: [stopped], catchingUp: [waiting('2026-12-13'), waiting('2026-12-20')] });
  expect(look([...old, { date: '2026-12-12', reason: 'boards-expired', at: NOW - 200 * HOUR, retriedAt: NOW - 25 * HOUR }]).problems).toEqual([stopped]);
  // One day that never ends is the same.
  expect(look(old, { ghostOldDate: '2026-12-12', ghostOldSince: NOW - 73 * HOUR }).problems)
    .toEqual(['The ghost-bus recount for 2026-12-12 is still unfinished after 3 days, and older days wait behind it.']);
  // A day added since yesterday is news once, even while old ones are being counted.
  const fresh = (hours: number) => look([{ date: '2026-12-24', reason: 'prior-rollup-pending', at: NOW - hours * HOUR }], { ghostOldDate: '2026-12-12', ghostOldSince: NOW });
  expect(fresh(23)).toEqual({ problems: [waiting('2026-12-24')], catchingUp: [] });
  expect(fresh(25)).toEqual({ problems: [], catchingUp: [waiting('2026-12-24')] });
  // A day that used its try is given up, never catching up.
  expect(look([{ date: '2026-12-20', reason: 'storage-limit', retriedAt: NOW - HOUR }], { ghostOldDate: '2026-12-12', ghostOldSince: NOW }))
    .toEqual({ problems: ['The ghost-bus count for 2026-12-20 was given up: its space was full.'], catchingUp: [] });
  // A set time for the next try is kept to, give or take a day.
  const timed = (againAt: number) => look([{ date: '2026-12-22', reason: 'archive-errors', at: NOW - 60 * HOUR, againAt }]).problems;
  expect(timed(NOW + 40 * HOUR)).toEqual([]);
  expect(timed(NOW - 25 * HOUR)).toEqual([stopped]);
  // The same for a better recount of a day that has its first count.
  const better = (more: object) => look([], { ghostRecountsDropped: [{ date: '2026-12-02', reason: 'archive-errors', at: NOW - 30 * HOUR, ...more }] });
  expect(better({ againAt: NOW + HOUR })).toEqual({ problems: [],
    catchingUp: ['The better ghost-bus recount for 2026-12-02 was given up: the archive kept failing. Its first count stays, and Dale tries the recount again.'] });
  expect(better({})).toEqual({ problems: ['The better ghost-bus recount for 2026-12-02 was given up: the archive kept failing. Its first count stays.'], catchingUp: [] });
});

it('reports a missing saved schedule and says when a context limit gets one retry', () => {
  const check = (reason: string, more: object = {}, now = NOW) => {
    const base = healthy();
    return limitProblems({ ...base, transitTrouble: { ...base.transitTrouble, ghostPendingDate: null,
      ghostDaysSkipped: [{ date: '2026-12-24', reason, ...more }] } }, now);
  };
  expect(check('schedule-context-unavailable')).toEqual([
    'The ghost-bus count for 2026-12-24 was given up: the saved schedule for that day could not be read, or two schedules of that day plan different trips.',
  ]);
  // Skipped by a server that could not yet compare two schedules, so it still has a try to come, until that try is used.
  const before = Date.parse('2026-12-26T02:05:59Z'), later = Date.parse('2026-12-26T23:00:00Z');
  expect(check('schedule-context-unavailable', { at: before }, later)).toEqual(['The ghost-bus count for 2026-12-24 is still missing: '
    + 'the saved schedule for that day could not be read, or two schedules of that day plan different trips. Dale tries it again from the saved originals.']);
  expect(check('schedule-context-unavailable', { at: before, retriedAt: later }, later)[0]).toContain('was given up');
  expect(check('schedule-context-unavailable', { at: later }, later)[0]).toContain('was given up');
  expect(check('context-limit', { at: NOW - 3_600_000 })).toEqual([
    'The ghost-bus count for 2026-12-24 is still missing: finding the saved schedule hit a read, time or size limit. Dale tries it again from the saved originals.',
  ]);
});
