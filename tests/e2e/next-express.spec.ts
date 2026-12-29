import AxeBuilder from '@axe-core/playwright';
import { test, expect } from '@playwright/test';
import { strings } from '../../src/ui/i18n';
import { expressDataset } from '../helpers/express';
import { LIVE_SOURCE } from '../../src/domain/liveBus';
import type { DepartureRequest } from '../../src/domain/liveDepartures';

// "Your trip" stays folded, as it is when Jeff opens the app: the line sits right under the buses.
// Keep this intercepted synthetic schedule independent of the production service-worker cache.
test.use({ serviceWorkers: 'block' });
for (const lang of ['en', 'es'] as const) test(`one small line names the next express and when it reaches the city, ${lang}`, async ({ page }) => {
    const ds = expressDataset();
  await page.route('**/data/corridor.json', (route) => route.fulfill({ json: ds }));
  await page.addInitScript((lang) => {
    localStorage.setItem('arriba.favorites.v1', JSON.stringify([{ id: 'express-preview', label: 'Demo commute', fromStopId: 'D1', toStopId: 'PABT', routeIds: [] }]));
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang, skin: 'clean', theme: 'light', count: 3 }));
  }, lang);
  await page.setViewportSize({ width: 320, height: 900 });
  await page.goto('/?printed=1&now=2026-11-04T07:00');
  const card = page.locator('article[data-favorite-id="express-preview"]'), cue = card.getByTestId('next-express');
  await expect(card.locator('.dep .route-badge')).toHaveText(['165', '165', '165']);
  await expect(cue).toHaveText(lang === 'en' ? 'Next express 165 7:40 AM, in the city 8:20 AM' : 'Próximo expreso 165 7:40 a. m., en la ciudad 8:20 a. m.');
  await expect(card.locator('.dep-boards + [data-testid="next-express"]')).toBeVisible();
  await expect(cue).not.toContainText(lang === 'en' ? 'Scheduled only' : 'Solo horario');
  // It stands out: its own amber strip, no smaller than the clock times on the boards above it.
  await expect(cue).toHaveCSS('background-color', 'rgb(255, 201, 60)');
  expect(await cue.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(await card.locator('.dep-time').first().evaluate((el) => parseFloat(getComputedStyle(el).fontSize)));
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([]);
  if (lang === 'en') await page.screenshot({ path: 'test-results/next-express-preview.png', fullPage: true });
  // Once the express enters the main three rows, the extra cue disappears.
  await page.goto('/?printed=1&now=2026-11-04T07:11');
  await expect(cue).toHaveCount(0);
  await expect(card).toContainText(strings[lang].gateTurnpikeExpress);
  await expect(card).not.toContainText('165T'); await expect(card.locator('.dep .route-badge')).toContainText(['165', '165']);
});

test('a live express carries its source and age: in the Dashboard pill, and on the line itself in the other cards', async ({ page }) => {
  const API = 'https://dale-live.test.workers.dev', now = Date.parse('2026-11-04T07:00:00-05:00'), cors = { 'access-control-allow-origin': '*' };
  const ds = expressDataset();
  ds.trips = ds.trips.map(trip => ({ ...trip, arrivals: trip.times }));
  ds.meta = { ...ds.meta, demo: false, feedVersion: 'fixture-live', realtime: { provider: 'njt-bus-g2' } } as typeof ds.meta;
  await page.clock.install({ time: now });
  await page.addInitScript(() => {
    const trip = { fromStopId: 'D1', toStopId: 'PABT', routeIds: [] };
    localStorage.setItem('arriba.favorites.v1.g2', JSON.stringify([{ id: 'one', label: 'One', ...trip }, { id: 'two', label: 'Two', ...trip }]));
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang: 'en', skin: 'household', theme: 'light', count: 3 }));
  });
  await page.route(API + '/**', r => r.fulfill({ status: 503, body: 'Synthetic unavailable', headers: cors }));
  await page.route(API + '/v1/schedule', r => r.fulfill({ json: ds, headers: cors }));
  await page.route(API + '/v1/departures?**', r => {
    const queries = JSON.parse(new URL(r.request().url()).searchParams.get('q')!) as DepartureRequest[], observedAt = now - 40_000;
    return r.fulfill({ headers: cors, json: { v: 1, source: LIVE_SOURCE, feedVersion: 'fixture-live', receivedAt: now, vehicles: { state: 'ok', timestamp: now - 10_000 }, updates: { state: 'ok', timestamp: observedAt },
      // NJ Transit has a time for the express only, three minutes late.
      // And a time at the stop, but none for the city, for a local 20 minutes late.
      items: queries.map(query => query.tripId === 'local-1' ? { query, updatedAt: observedAt, departure: { stopIndex: query.stopIndex, at: Date.parse('2026-11-04T07:30:00-05:00'), observedAt, kind: 'departure' } }
        : query.tripId !== 'express' ? { query } : { query, updatedAt: observedAt,
        departure: { stopIndex: query.stopIndex, at: Date.parse('2026-11-04T07:43:00-05:00'), observedAt, kind: 'departure' }, arrival: { stopIndex: query.toStopIndex, at: Date.parse('2026-11-04T08:25:00-05:00'), observedAt, kind: 'arrival' } }) } });
  });
  await page.goto('/?live=1');
  const lines = page.getByTestId('next-express');
  await expect(lines).toHaveCount(2);
  await expect(lines.first()).toContainText(/7:43 AM, in the city .*8:25 AM/);
  await expect(page.locator('.fav-dashboard .dash-section-head').first()).toContainText(/updated 4\ds ago/);
  await expect(lines.first().locator('.muted')).toHaveCount(0);
  // The late local gets there about as late as it is at the stop; the ones with no live time keep the timetable's.
  const lands = (trip: string) => page.locator(`.fav-dashboard [data-trip-instance^="${trip}@"] .dep-arrival-scheduled`).first();
  await expect(lands('local-1')).toHaveText(/8:25 AM/);
  await expect(lands('local-1')).toContainText('~');
  await expect(lands('local-0')).toHaveText('8:00 AM');
  await expect(lines.nth(1).locator('.muted')).toBeVisible();
  await expect(lines.nth(1).locator('.muted')).toContainText(/NJ Transit.*4\d/);
  expect((await new AxeBuilder({ page }).include('[data-testid="next-express"]').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([]);
  if (process.env.SHOT) { await page.setViewportSize({ width: 390, height: 1100 }); await page.screenshot({ path: process.env.SHOT, fullPage: true }); }
});
