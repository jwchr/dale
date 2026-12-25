import { expect, test } from '@playwright/test';
import { LIVE_SOURCE } from '../../src/domain/liveBus';
import type { DepartureRequest } from '../../src/domain/liveDepartures';
import type { Dataset } from '../../src/domain/types';
import { liveDataset } from '../helpers/liveBus';

// Christmas Day 2026: NJ Transit's file left one garage on weekday buses while its own holiday table says Sunday.
const API = 'https://dale-live.test.workers.dev';
const NOW = Date.parse('2026-12-25T12:20:00Z'); // 7:20 AM in New Jersey
const cors = { 'access-control-allow-origin': '*' };
function christmas(): Dataset {
  const ds = structuredClone(liveDataset), base = ds.trips.find((t) => t.id === 'T1')!;
  const trip = (id: string, serviceId: string, later: number) => ({ ...base, id, serviceId, times: base.times.map((t) => t + later * 60), arrivals: base.arrivals!.map((t) => t === null ? null : t + later * 60) });
  ds.trips = [trip('right-garage', 'WESTWOOD-614-Sunday', 0), trip('sunday-bus', 'ORADELL-614-Sunday', 4), trip('weekday-bus', 'ORADELL-614-WeekDay', 8)];
  const cal = (days: number[], added: string[] = []) => ({ days: [0, 1, 2, 3, 4, 5, 6].map((d) => days.includes(d)) as Dataset['calendars'][string]['days'], start: '20261223', end: '20270122', added, removed: [] });
  ds.calendars = { 'WESTWOOD-614-Sunday': cal([6], ['20261225']), 'ORADELL-614-Sunday': cal([6]), 'ORADELL-614-WeekDay': cal([0, 1, 2, 3, 4]) };
  return ds;
}

test('Christmas Day shows the Sunday buses, and one the server does not know never costs the others their live times', async ({ page }) => {
  const ds = christmas(), asked = new Set<string>();
  await page.clock.install({ time: NOW });
  await page.addInitScript(() => {
    localStorage.setItem('arriba.favorites.v1.g2', JSON.stringify([{ id: 'xmas', label: 'My commute', fromStopId: '2', toStopId: '3', routeIds: ['10'] }]));
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang: 'en', skin: 'clean', theme: 'light', count: 3 }));
  });
  await page.route(API + '/**', (r) => r.abort('failed'));
  await page.route(API + '/v1/schedule', (r) => r.fulfill({ json: ds, headers: cors }));
  await page.route(API + '/v1/departures?**', (r) => {
    const queries = JSON.parse(new URL(r.request().url()).searchParams.get('q')!) as DepartureRequest[];
    for (const q of queries) asked.add(q.tripId);
    // The real server refuses the whole request when its own schedule does not run one of the buses that day.
    if (queries.some((q) => q.tripId !== 'right-garage')) return r.fulfill({ status: 400, headers: cors });
    return r.fulfill({ headers: cors, json: { v: 1, source: LIVE_SOURCE, feedVersion: ds.meta.feedVersion, receivedAt: NOW, vehicles: { state: 'ok', timestamp: NOW - 10_000 }, updates: { state: 'ok', timestamp: NOW - 20_000 },
      items: queries.map((query) => ({ query, updatedAt: NOW - 20_000, departure: { stopIndex: query.stopIndex, at: NOW + 300_000, observedAt: NOW - 20_000, kind: 'departure' } })) } });
  });
  await page.goto('/?live=1');
  const row = (id: string) => page.locator(`.deps li[data-trip-instance="${id}@20261225"]`);
  await expect(row('right-garage')).toBeVisible();
  await expect(row('sunday-bus')).toBeVisible();
  await expect(row('weekday-bus')).toHaveCount(0);
  await expect.poll(() => [...asked]).toEqual(['right-garage']);
  await expect(row('right-garage').locator('.ontime-late')).toHaveText('5 min late');
  await expect(row('sunday-bus').locator('.dep-time')).toContainText('7:24 AM');
});
