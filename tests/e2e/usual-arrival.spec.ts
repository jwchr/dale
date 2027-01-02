import { test, expect, devices } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { liveDataset } from '../helpers/liveBus';
import { parseDataset } from '../../src/domain/dataset';
import { addToCell, parseConfidenceQuery, summarize, type ConfidenceCell } from '../../src/domain/arrivalConfidence';
import { LIVE_SOURCE } from '../../src/domain/liveBus';
import type { DepartureBatch, DepartureRequest } from '../../src/domain/liveDepartures';
import { serviceTimeToInstant } from '../../src/domain/time';

const API = 'https://dale-live.test.workers.dev';
const PIN = '2026-11-04T17:00:00-05:00';
const NOW = Date.parse(PIN), OBSERVED = NOW - 20_000;
/** Each bus is due at Port Authority 30 minutes after the stop. `usual`: how late it was there on the five days before. */
const buses = [
  { id: 'plain', minute: 5, usual: [9, 9, 9, 9, 9] },
  { id: 'late-4', minute: 15, late: 4, usual: [9, 9, 9, 9, 9] },
  { id: 'late-12', minute: 25, late: 12, usual: [9, 9, 9, 9, 9] },
  { id: 'over-20', minute: 35, usual: [3, 25, 25, 31, 40] },
  { id: 'new-trip', minute: 45, usual: [9, 9] },
] as { id: string; minute: number; late?: number; usual: number[] }[];
const DAYS = ['20261028', '20261029', '20261030', '20261102', '20261103'];

function schedule(terminal: boolean) {
  const ds = structuredClone(liveDataset);
  const { patternId, serviceId } = ds.trips.find(trip => trip.id === 'T1')!;
  ds.trips = buses.map(({ id, minute }) => {
    const stop = (17 * 60 + minute) * 60, times = [stop - 300, stop, stop + 1800];
    return { id, patternId, serviceId, times, arrivals: times };
  });
  // The sample's last stop is Port Authority.
  if (!terminal) for (const stop of ds.stops) delete stop.terminal;
  return parseDataset(ds);
}

test.use({ ...devices['Pixel 7'], viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });

for (const terminal of [true, false]) test(terminal
  ? 'the home list says when each bus usually really gets to Port Authority'
  : 'a trip that ends somewhere else says nothing about Port Authority', async ({ page }) => {
  const ds = schedule(terminal), asked: string[] = [], headers = { 'access-control-allow-origin': '*' };
  await page.clock.setFixedTime(NOW);
  await page.addInitScript(() => {
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang: 'en', skin: 'household', theme: 'light', count: 5 }));
    localStorage.setItem('arriba.favorites.v1.g2', JSON.stringify([{ id: 'usual', label: 'Fictional commute', fromStopId: '2', toStopId: '3', routeIds: ['10'] }]));
  });
  await page.route(`${API}/**`, route => route.abort());
  await page.route(`${API}/v1/schedule`, route => route.fulfill({ json: ds, headers }));
  await page.route(`${API}/v1/departures?**`, route => {
    const queries = JSON.parse(new URL(route.request().url()).searchParams.get('q')!) as DepartureRequest[];
    const body: DepartureBatch = { v: 1, source: LIVE_SOURCE, feedVersion: ds.meta.feedVersion, receivedAt: NOW,
      vehicles: { state: 'ok', timestamp: OBSERVED }, updates: { state: 'ok', timestamp: OBSERVED },
      items: queries.map(query => {
        const bus = buses.find(item => item.id === query.tripId);
        if (bus?.late === undefined || query.serviceDate !== '20261104') return { query };
        return { query, updatedAt: OBSERVED, departure: { stopIndex: query.stopIndex, kind: 'departure', at: NOW + (bus.minute + bus.late) * 60_000, observedAt: OBSERVED } };
      }) };
    return route.fulfill({ json: body, headers });
  });
  await page.route(`${API}/v1/arrival-confidence?**`, route => {
    const key = parseConfidenceQuery(new URL(route.request().url()).searchParams, ds);
    if (!key) return route.fulfill({ status: 400, headers });
    asked.push(`${key.stopId}/${key.schedMinute}`);
    const bus = key.stopId === '3' ? buses.find(item => 17 * 60 + item.minute + 30 === key.schedMinute) : undefined;
    const cell = (bus?.usual ?? []).reduce<ConfidenceCell | undefined>((value, delay, index) => addToCell(value, { key, serviceDate: DAYS[index]!, delaySeconds: delay * 60,
      arrivedAt: serviceTimeToInstant(DAYS[index]!, key.schedMinute * 60, ds.meta.timezone) + delay * 60_000 }), undefined);
    return route.fulfill({ json: summarize(cell, key, 'Synthetic test history'), headers });
  });
  const line = (id: string) => page.locator(`.dep-boards > li[data-trip-instance="${id}@20261104"] .dep-usual-arrival`);
  await page.goto(`/?live=1&now=${encodeURIComponent(PIN)}`);
  await expect.poll(() => asked.filter(key => key.startsWith('2/')).length).toBe(5);
  if (!terminal) { await expect(page.locator('.dep-usual-arrival')).toHaveCount(0); expect(asked.filter(key => key.startsWith('3/'))).toEqual([]); return; }

  const basis = 'Source: NJ Transit GPS, measured by Dale! From 5 days of arrivals, Oct 28, 2026 to Nov 3, 2026.';
  await expect(line('plain')).toHaveText(`Usually gets to Port Authority 5:44 PM ${basis}`);
  // Running 4 minutes late it is due at 5:49, still sooner than it usually gets there.
  await expect(line('late-4')).toHaveText(`Usually gets to Port Authority 5:54 PM ${basis}`);
  // Running 12 minutes late it is due at 6:07: the usual 6:04 would only contradict that.
  await expect(line('late-12')).toHaveCount(0);
  await expect(line('over-20')).toContainText(/^Usually gets to Port Authority after 6:25\sPM/);
  await expect(line('new-trip')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  // Under both clocks, never between them or beside one.
  const row = page.locator('.dep-boards > li[data-trip-instance="late-4@20261104"]'), box = async (part: string) => (await row.locator(part).boundingBox())!;
  const [usual, clock] = [await box('.dep-usual-arrival'), await box('.destination-clock')];
  expect(usual.y).toBeGreaterThanOrEqual(clock.y + clock.height - 1);
  await page.locator('.dep-boards').screenshot({ path: test.info().outputPath('usual-arrival.png') });
  await page.clock.resume();
  expect((await new AxeBuilder({ page }).include('.dep-boards').analyze()).violations).toEqual([]);
});
