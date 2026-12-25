import { expect, test, type Page } from '@playwright/test';
import { liveDataset } from '../helpers/liveBus';
import { strings } from '../../src/ui/i18n';

test.use({ viewport: { width: 390, height: 800 }, serviceWorkers: 'block' });
const API = 'https://dale-live.test.workers.dev';
const cors = { 'access-control-allow-origin': '*' };

async function ride(page: Page, buses: (now: number) => unknown) {
  await page.addInitScript(() => {
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang: 'en', skin: 'clean', theme: 'light', count: 3 }));
    localStorage.setItem('arriba.favorites.v1.g2', JSON.stringify([{ id: 'map-test', label: 'Map test', fromStopId: '2', toStopId: '3', routeIds: ['10'] }]));
  });
  await page.route(API + '/**', route => route.abort());
  await page.route(API + '/v1/schedule', route => route.fulfill({ json: liveDataset, headers: cors }));
  await page.route(API + '/v1/buses', route => { const body = buses(Date.now()); return body ? route.fulfill({ json: body, headers: cors }) : route.abort(); });
  await page.goto('/?live=1&now=2026-11-04T07:20');
  await page.getByRole('button', { name: /7:20/ }).first().click();
  await page.getByRole('button', { name: 'Lock onto this bus', exact: true }).click();
  const t = strings.en;
  await page.getByRole('button', { name: t.busLock.begin, exact: true }).click();
  await page.getByRole('button', { name: t.busLock.arrived, exact: true }).click();
  await page.getByRole('button', { name: t.busLock.boarded, exact: true }).click();
  return page.getByRole('dialog');
}
const bus = (trip: string, route: string, observedAt: number) => ({ trip, route, headsign: 'New York', lat: 40.85, lon: -74.05, observedAt });

test('other reporting buses are counted under the map; an old report is left out', async ({ page }) => {
  const dialog = await ride(page, now => ({ v: 1, source: 'NJ Transit', receivedAt: now, buses: [
    bus('other-1@20261104', '165', now - 5_000), bus('other-2@20261104', '163', now - 20_000), bus('old@20261104', '144', now - 3_600_000)] }));
  await expect(dialog.locator('.map-others')).toHaveText(/^2 other buses live · NJ Transit · newest\s\d{1,2}:\d{2}\s[AP]M$/);
  await expect(dialog.locator('[data-others]')).toHaveAttribute('data-others', '2');
});

test('buses placed by the second NJ Transit feed are credited to it, with what their time means', async ({ page }) => {
  let first = 'main';
  const dialog = await ride(page, now => ({ v: 1, source: 'NJ Transit GTFS-RT G2', receivedAt: now, buses: [
    { ...bus('other-1@20261104', '165', now - 5_000), via: 'busdv2' }, { ...bus('other-2@20261104', '163', now - 20_000), ...(first === 'second' && { via: 'busdv2' }) }] }));
  await expect(dialog.locator('.map-others')).toHaveText(/^2 other buses live · NJ Transit GTFS-RT G2 · 1 from NJ Transit bus locations \(BUSDV2\), timed when Dale received it · newest\s\d/);
  first = 'second';
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(dialog.locator('.map-others')).toHaveText(/^2 other buses live · NJ Transit bus locations \(BUSDV2\), timed when Dale received them · newest\s\d/);
});

test('no bus list answer means no count and no dots', async ({ page }) => {
  const dialog = await ride(page, () => undefined);
  await expect(dialog.locator('.map-views')).toBeVisible();
  await expect(dialog.locator('.map-others')).toHaveCount(0);
});

test('a malformed bus list is ignored', async ({ page }) => {
  const dialog = await ride(page, now => ({ v: 1, source: 'NJ Transit', receivedAt: now, buses: [{ trip: 'x', route: '165', lat: 999, lon: 0, observedAt: now }] }));
  await expect(dialog.locator('.map-views')).toBeVisible();
  await expect(dialog.locator('.map-others')).toHaveCount(0);
});
