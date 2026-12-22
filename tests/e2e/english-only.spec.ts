import { test, expect, type Page } from '@playwright/test';
import { liveDataset, NOW } from '../helpers/liveBus';

// The build riders get has Spanish paused (D109). Every other test runs the Spanish-enabled test build, so this one
// opens a copy built without VITE_SPANISH (scripts/build-test-app.mjs) and checks that Spanish cannot be reached.
test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
const API = 'https://dale-live.test.workers.dev';

async function open(page: Page, base: string) {
  await page.clock.install({ time: NOW });
  await page.addInitScript(() => {
    // A phone that chose Spanish and two-language buttons before the pause.
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang: 'es', theme: 'light', bilingualButtons: true }));
    localStorage.setItem('arriba.favorites.v1.g2', JSON.stringify([{ id: 'en-only', label: 'My trip', fromStopId: '2', toStopId: '3', routeIds: ['10'] }]));
  });
  for (const path of ['/v1/live?**', '/v1/departures?**', '/v1/geometry?**']) await page.route(API + path, r => r.abort('failed'));
  await page.route(API + '/v1/schedule', r => r.fulfill({ json: liveDataset }));
  await page.goto(`${base}?live=1`);
  await expect(page.locator('.dep').first()).toBeVisible();
}

async function expectEnglishOnly(page: Page) {
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.locator('.tab[data-tab="household"]')).toHaveText('Settings');
  await page.locator('.tab[data-tab="household"]').click();
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Español' })).toHaveCount(0);
  await expect(page.locator('.bilingual-buttons')).toHaveCount(0);
}

test('the riders\' build is English only, even on a phone that had Spanish saved', async ({ page }) => {
  await open(page, '/english-test/');
  await expectEnglishOnly(page);
});

test('the same check fails on the Spanish-enabled test build, so it really tells the two builds apart', async ({ page }) => {
  await open(page, '/');
  await expect(page.locator('html')).toHaveAttribute('lang', 'es');
  await page.locator('.tab[data-tab="household"]').click();
  await expect(page.getByRole('button', { name: 'Español' }).first()).toBeVisible();
});
