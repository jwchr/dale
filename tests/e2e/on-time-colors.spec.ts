import { test, expect, devices } from '@playwright/test';
import { liveDataset } from '../helpers/liveBus';
import { parseDataset } from '../../src/domain/dataset';
import { addToCell, parseConfidenceQuery, summarize, type ConfidenceCell } from '../../src/domain/arrivalConfidence';
import { LIVE_SOURCE } from '../../src/domain/liveBus';
import type { DepartureBatch, DepartureRequest } from '../../src/domain/liveDepartures';
import { serviceTimeToInstant } from '../../src/domain/time';

const API = 'https://dale-live.test.workers.dev';
const PIN = '2026-11-04T17:00:00-05:00';
const NOW = Date.parse(PIN), OBSERVED = NOW - 20_000;
const cases = [
  { id: 'on-time', minute: 7, delay: 1, color: 'rgb(127, 224, 160)', en: 'On time', es: 'A tiempo' },
  { id: 'late', minute: 15, delay: 4, color: 'rgb(255, 180, 84)', en: '4 min late', es: '4 min tarde' },
  { id: 'very-late', minute: 25, delay: 10, color: 'rgb(198, 40, 40)', en: '10 min late', es: '10 min tarde' },
  { id: 'early', minute: 40, delay: -3, color: 'rgb(201, 167, 255)', en: '3 min early', es: '3 min antes' },
] as const;
const ds = schedule();

function schedule() {
  const ds = structuredClone(liveDataset);
  const { patternId, serviceId } = ds.trips.find(trip => trip.id === 'T1')!;
  ds.trips = [...cases, { id: 'scheduled', minute: 55 }].map(({ id, minute }) => {
    const stop = (17 * 60 + minute) * 60;
    const times = [stop - 300, stop, stop + 1800];
    return { id, patternId, serviceId, times, arrivals: times };
  });
  return parseDataset(ds);
}

test.use({ ...devices['Pixel 7'], viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });

test('Dashboard shows punctuality and exact-stop arrival ranges in English and Spanish at 390px', async ({ page }) => {
  const confidenceCalls: string[] = [];
  let releaseHistory!: () => void;
  const holdHistory = new Promise<void>(resolve => { releaseHistory = resolve; });
  await page.clock.setFixedTime(NOW);
  await page.addInitScript(() => {
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang: 'en', skin: 'household', theme: 'light', count: 5 }));
    localStorage.setItem('arriba.favorites.v1.g2', JSON.stringify([
      { id: 'on-time-fixture', label: 'Fictional commute', fromStopId: '2', toStopId: '3', routeIds: ['10'] },
    ]));
  });
  const headers = { 'access-control-allow-origin': '*' };
  await page.route(`${API}/**`, route => route.abort());
  await page.route(`${API}/v1/schedule`, route => route.fulfill({ json: ds, headers }));
  await page.route(`${API}/v1/departures?**`, route => {
    const queries = JSON.parse(new URL(route.request().url()).searchParams.get('q')!) as DepartureRequest[];
    const body: DepartureBatch = {
      v: 1, source: LIVE_SOURCE, feedVersion: ds.meta.feedVersion, receivedAt: NOW,
      vehicles: { state: 'ok', timestamp: OBSERVED }, updates: { state: 'ok', timestamp: OBSERVED },
      items: queries.map(query => {
        const bus = cases.find(item => item.id === query.tripId);
        if (!bus || query.serviceDate !== '20261104') return { query };
        const at = NOW + (bus.minute + bus.delay) * 60_000;
        return { query, updatedAt: OBSERVED, departure: { stopIndex: query.stopIndex, kind: 'departure', at, observedAt: OBSERVED } };
      }),
    };
    return route.fulfill({ json: body, headers });
  });
  await page.route(`${API}/v1/arrival-confidence?**`, async route => {
    const params = new URL(route.request().url()).searchParams;
    const key = parseConfidenceQuery(params, ds);
    if (!key) return route.fulfill({ status: 400, headers });
    confidenceCalls.push(`${key.stopId}/${params.get('sched')}`);
    if (key.schedMinute === 17 * 60 + 15) return route.fulfill({ status: 503, headers });
    if (key.schedMinute !== 17 * 60 + 7) return route.fulfill({ json: summarize(undefined, key, ''), headers });
    await holdHistory;
    // Rank 1 is in [0,1) and rank 9 is in [18,19), so 5:07 to 5:26 PM.
    const days = ['20261021', '20261022', '20261023', '20261026', '20261027', '20261028', '20261029', '20261030', '20261102', '20261103'];
    const delays = [0, 0, 2, 3, 4, 7, 11, 14, 18, 19];
    const cell = days.reduce<ConfidenceCell | undefined>((value, serviceDate, index) => {
      const delay = delays[index]!;
      const scheduledAt = serviceTimeToInstant(serviceDate, key.schedMinute * 60, ds.meta.timezone);
      return addToCell(value, { key, serviceDate, delaySeconds: delay * 60, arrivedAt: scheduledAt + delay * 60_000 });
    }, undefined);
    return route.fulfill({ json: { ...summarize(cell, key, 'Synthetic test history'), scheduledDays: { measured: 10, scheduled: 12, from: '2026-10-19', to: '2026-11-03' } }, headers });
  });

  const row = (id: string) => page.locator(`.dep-boards > li[data-trip-instance="${id}@20261104"]`);
  const firstRange = row('on-time').locator('.dep-usual:not(.dep-usual-arrival)');
  const failedRange = row('late').locator('.dep-usual');
  const checkBadges = async (lang: 'en' | 'es') => {
    for (const item of cases) {
      const tag = row(item.id).locator(`.boarding-clock .ontime-${item.id}`);
      await expect(tag).toHaveText(item[lang]);
      await expect(tag).toHaveCSS('background-color', item.color);
    }
    await expect(row('scheduled')).toBeVisible();
    await expect(row('scheduled')).not.toContainText(/Scheduled only|Solo horario/i);
    await expect(row('scheduled').locator('.boarding-clock .badge-sched')).toHaveCount(0);
    await expect(row('scheduled').locator('.ontime')).toHaveCount(0);
    await expect(row('on-time').getByRole('button')).toHaveAccessibleName(lang === 'en' ? /Live\..*On time/ : /En vivo\..*A tiempo/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    // On a live row the usual range has its own line under both clocks, so it never pushes the arrival time to the side.
    const at = async (part: string) => (await row('on-time').locator(part).boundingBox())!;
    const [usual, first, second] = [await at('.dep-usual'), await at('.boarding-clock'), await at('.destination-clock')];
    expect(usual.y).toBeGreaterThanOrEqual(Math.max(first.y + first.height, second.y + second.height) - 1);
    expect(usual.x).toBeCloseTo(first.x, 0);
  };

  try {
    const failedResponse = page.waitForResponse(response => response.url().includes('/v1/arrival-confidence') && response.status() === 503);
    await page.goto(`/?live=1&now=${encodeURIComponent(PIN)}`);
    await failedResponse;
    await expect.poll(() => [...confidenceCalls].sort()).toEqual(['2/17:07', '2/17:15', '2/17:25', '2/17:40', '2/17:55',
      // And how late each one usually is at Port Authority (usual-arrival.spec.ts).
      '3/17:37', '3/17:45', '3/17:55', '3/18:10', '3/18:25']);
    await expect(firstRange).toHaveCount(0);
    releaseHistory();
    const enBasis = 'Source: NJ Transit GPS, measured by Dale! From 10 days of arrivals, Oct 21, 2026 to Nov 3, 2026. Measured on 10 of the last 12 scheduled weekdays.';
    await expect(firstRange).toHaveText(`Usually 5:07 to 5:26 PM ${enBasis}`);
    await expect(firstRange).toHaveAttribute('title', enBasis);
    await expect(firstRange.locator('.sr-only')).toHaveText(enBasis);
    await expect(failedRange).toHaveCount(0);
    await checkBadges('en');
    await page.locator('.dep-boards').screenshot({ path: test.info().outputPath('dashboard-en.png') });

    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'Español', exact: true }).click();
    await page.getByRole('button', { name: 'Inicio', exact: true }).click();
    await expect(firstRange).toHaveText(/^Normalmente 5:07 a 5:26\sp\.\s?m\. Fuente: GPS de NJ Transit, medido por Dale! Según 10 días de llegadas, del 21 oct\.? 2026 al 3 nov\.? 2026\. Medido en 10 de los últimos 12 días laborables programados\.$/);
    await expect(firstRange).toHaveAttribute('title', /^Fuente: GPS de NJ Transit, medido por Dale! Según 10 días de llegadas, del 21 oct\.? 2026 al 3 nov\.? 2026\. Medido en 10 de los últimos 12 días laborables programados\.$/);
    await expect(failedRange).toHaveCount(0);
    await checkBadges('es');
    expect(confidenceCalls.filter(key => key === '2/17:07')).toHaveLength(1);
    await page.locator('.dep-boards').screenshot({ path: test.info().outputPath('dashboard-es.png') });
  } finally {
    releaseHistory();
  }
});
