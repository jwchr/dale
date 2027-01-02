import { afterEach, expect, it, vi } from 'vitest';
import { loadLiveSchedule } from '../../src/data/liveSchedule';
import { loadNyLive } from '../../src/data/nyNow';
import { dayTypeOf } from '../../src/domain/arrivalConfidence';
import { HOLIDAY_CORRECTIONS, onlyByCorrection, withHolidayCorrections } from '../../src/domain/holidayCorrections';
import { departuresOn, isServiceActive } from '../../src/domain/schedule';
import type { Dataset } from '../../src/domain/types';
import { NY_API, nyDataset, nyPacket, nyTrip } from '../helpers/nyNow';

const XMAS = '20261225', WEEK = 'ORADELL-614-WeekDay', SUN = 'ORADELL-614-Sunday';
/** NJ Transit's file as published for Christmas 2026: one garage switched to Sunday, the other left on weekdays. */
function feed(change?: (ds: Dataset) => void): Dataset {
  const trip = (id: string, serviceId: string, at: number, pattern = 'local') => ({ ...nyTrip(id, pattern === 'local' ? [at, at + 5, at + 30] : [at, at + 30], pattern), serviceId });
  const ds = nyDataset(2, [trip('week-164', WEEK, 0, 'express'), trip('sun-164', SUN, 60, 'express'), trip('sun-165', 'WESTWOOD-614-Sunday', 70)]);
  const cal = (days: number[], added: string[] = []) => ({ days: [0, 1, 2, 3, 4, 5, 6].map((d) => days.includes(d)) as Dataset['calendars'][string]['days'], start: '20261223', end: '20270122', added, removed: [] as string[] });
  ds.calendars = { [WEEK]: cal([0, 1, 2, 3, 4]), [SUN]: cal([6]), 'WESTWOOD-614-Sunday': cal([6], [XMAS]) };
  change?.(ds);
  return ds;
}
const running = (ds: Dataset, date: string) => ds.trips.filter((t) => isServiceActive(ds.calendars[t.serviceId], date)).map((t) => t.id);
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('runs the Sunday buses on Christmas Day and leaves every other day alone', () => {
  const raw = feed(), before = structuredClone(raw), ds = withHolidayCorrections(raw);
  expect(running(raw, XMAS)).toEqual(['week-164', 'sun-165']);
  expect(running(ds, XMAS)).toEqual(['sun-164', 'sun-165']);
  expect(departuresOn(ds, { date: XMAS, stopIds: new Set(['stop-0']) }).map((d) => d.tripId)).toEqual(['sun-164', 'sun-165']);
  for (const date of ['20261224', '20261226', '20261227', '20261228', '20270101']) expect(running(ds, date), date).toEqual(running(raw, date));
  expect(dayTypeOf(ds.calendars[SUN]!, XMAS)).toBe('sunday');
  expect(raw).toEqual(before);
});

it('does nothing once NJ Transit fixes the file, or when either calendar is missing or already right', () => {
  for (const change of [
    (ds: Dataset) => { ds.calendars[WEEK]!.removed.push(XMAS); ds.calendars[SUN]!.added.push(XMAS); },
    (ds: Dataset) => { ds.calendars[WEEK]!.removed.push(XMAS); },
    (ds: Dataset) => { ds.calendars[SUN]!.added.push(XMAS); },
    (ds: Dataset) => { ds.calendars[SUN]!.removed.push(XMAS); },
    (ds: Dataset) => { delete ds.calendars[SUN]; },
    (ds: Dataset) => { delete ds.calendars[WEEK]; },
  ]) { const ds = feed(change); expect(withHolidayCorrections(ds)).toBe(ds); }
});

it('marks only the added buses, on that date only, as unknown to the server', () => {
  const raw = feed(), ds = withHolidayCorrections(raw);
  expect(onlyByCorrection(ds, 'sun-164', XMAS)).toBe(true);
  expect(onlyByCorrection(ds, 'sun-164', '20261227')).toBe(false);
  expect(onlyByCorrection(ds, 'sun-165', XMAS)).toBe(false);
  expect(onlyByCorrection(raw, 'sun-164', XMAS)).toBe(false);
});

it('never names a corrected bus in a live request, so the other buses keep their live data', async () => {
  const ds = withHolidayCorrections(feed()), at = Date.parse('2026-12-25T13:00:00Z');
  const rows = departuresOn(ds, { date: XMAS, stopIds: new Set(['stop-0']) }).map((dep) => ({ dep, query: { tripId: dep.tripId, serviceDate: XMAS, stopIndex: 0, toStopIndex: dep.pattern.stopIds.length - 1 } }));
  expect(rows).toHaveLength(2);
  const asked: string[] = [];
  await loadNyLive(ds, rows as unknown as Parameters<typeof loadNyLive>[1], NY_API, () => at, new AbortController().signal, async (url) => {
    const queries = JSON.parse(new URL(String(url)).searchParams.get('q')!);
    asked.push(...queries.map((q: { tripId: string }) => q.tripId));
    return Response.json(nyPacket(ds, queries));
  });
  expect(asked).toEqual(['sun-165']);
});

it('is applied to the downloaded schedule, while the saved copy keeps NJ Transit\'s own text', async () => {
  const text = JSON.stringify(feed()); let kept: string | undefined;
  vi.stubGlobal('caches', { open: async () => ({ match: async () => undefined, put: async (_: string, r: Response) => { kept = await r.text(); } }) });
  vi.stubGlobal('fetch', vi.fn(async () => new Response(text)));
  const { ds } = await loadLiveSchedule(NY_API, new AbortController().signal);
  expect(running(ds, XMAS)).toEqual(['sun-164', 'sun-165']);
  expect(kept).toBe(text);
});

it('puts back a line NJ Transit\'s file left out on New Year\'s Day, only while no garage runs it', () => {
  const NYD = '20270101', SAT = 'IRONBOND-614-Saturday';
  // New Year's Day 2027 as it was: the file had no 355 at all, and NJ Transit's table listed it as Saturday. Its day has passed, so the entry lives here.
  const LEFT_OUT = [{ date: NYD, right: SAT, source: 'https://www.njtransit.com/bus-holiday-schedules/new-years-day-112027' }];
  const feed355 = (change?: (ds: Dataset) => void) => {
    const ds = nyDataset(2, [{ ...nyTrip('sat-355', [0, 5, 30]), serviceId: SAT }, { ...nyTrip('sun-355', [9, 14, 39]), serviceId: 'MEADLAND-614-Sunday' }]);
    const cal = (day: number): Dataset['calendars'][string] => ({ days: [0, 1, 2, 3, 4, 5, 6].map((d) => d === day) as Dataset['calendars'][string]['days'], start: '20261223', end: '20270122', added: [], removed: [] });
    ds.calendars = { [SAT]: cal(5), 'MEADLAND-614-Sunday': cal(6) };
    change?.(ds);
    return ds;
  };
  const ds = withHolidayCorrections(feed355(), LEFT_OUT);
  expect(withHolidayCorrections(feed355()), 'the real list no longer holds it').toEqual(feed355());
  expect(running(ds, NYD)).toEqual(['sat-355']);
  expect(dayTypeOf(ds.calendars[SAT]!, NYD)).toBe('saturday');
  expect(onlyByCorrection(ds, 'sat-355', NYD)).toBe(true);
  for (const change of [
    (d: Dataset) => { d.calendars['MEADLAND-614-Sunday']!.added.push(NYD); },
    (d: Dataset) => { d.calendars['IRONBOND-NYR'] = { ...d.calendars[SAT]!, days: [false, false, false, false, false, false, false], added: [NYD] }; },
    (d: Dataset) => { d.calendars[SAT]!.removed.push(NYD); },
    (d: Dataset) => { d.calendars[SAT]!.added.push(NYD); },
  ]) { const fixed = feed355(change); expect(withHolidayCorrections(fixed, LEFT_OUT)).toBe(fixed); }
});

it('gives every correction a real date, two calendars and NJ Transit\'s own page as its source', () => {
  for (const c of HOLIDAY_CORRECTIONS) {
    expect(c.date).toMatch(/^20\d{6}$/); expect(c.wrong).not.toBe(c.right);
    expect(new URL(c.source).hostname).toBe('www.njtransit.com');
  }
});
