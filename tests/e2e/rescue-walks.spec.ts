import { expect, test, type Page, type Route } from '@playwright/test';
// @ts-expect-error plain ESM script without type declarations
import { buildDataset } from '../../scripts/gtfs-lib.mjs';
// @ts-expect-error plain ESM script without type declarations
import { buildRescueSchedule } from '../../scripts/rescue-schedule.mjs';
import { syntheticGtfs } from '../helpers/syntheticGtfs';

const API = 'https://dale-live.test.workers.dev';
const files = syntheticGtfs();
const corridor = buildDataset(files, {
  routeShortNames: ['163', '164', '165', '165T'], splitVariants: true, feedVersion: 'synthetic01',
  source: 'NJ Transit GTFS BUS G2', builtAt: '2026-11-19T10:00:00Z',
});
corridor.meta.realtime = { provider: 'njt-bus-g2' };
const wider = buildRescueSchedule(files, corridor, { builtAt: corridor.meta.builtAt }).schedule;
const walks = {
  v: 1, source: '© OpenStreetMap contributors, ODbL 1.0', osmBase: '2026-11-19T10:00:00Z',
  feedVersion: corridor.meta.feedVersion, maxM: 800, walks: { N30: ['S30', 410], S30: [] },
  at: Object.fromEntries(['N30', 'S30'].map(id => { const s = [...corridor.stops, ...wider.stops].find((x: { id: string }) => x.id === id); return [id, [s.lat, s.lon]]; })),
};

test.use({ serviceWorkers: 'block' });

async function openRescue(page: Page, serveWalks: (route: Route) => Promise<void>) {
  let requests = 0;
  await page.addInitScript(() => {
    localStorage.setItem('arriba.favorites.v1.g2', JSON.stringify([
      { id: 'home', label: 'Home', fromStopId: 'S5', toStopId: 'S30', routeIds: [] },
    ]));
  });
  await page.route(API + '/v1/geometry?**', r => r.abort('failed'));
  await page.route(API + '/v1/departures?**', r => r.abort('failed'));
  await page.route(API + '/v1/schedule', r => r.fulfill({ json: corridor }));
  await page.route(API + '/v1/schedule?**', r => r.fulfill({ json: wider }));
  await page.route('**/data/walks.json', r => { requests++; return serveWalks(r); });
  await page.goto('/?now=2026-11-19T18:00');
  const chip = page.locator('.rescue-chip').first();
  await expect(chip).toBeVisible();
  expect(requests).toBe(0);
  const response = page.waitForResponse('**/data/walks.json');
  await chip.click();
  await (await response).finished();
  expect(requests).toBe(1);
  return page.locator('.rescue');
}

test('Get me home shows the mapped walk from the drop-off stop', async ({ page }) => {
  const rescue = await openRescue(page, r => r.fulfill({ json: walks }));
  await expect(rescue).toContainText('Gets off at Side St Near 30 St, about 6 min walk (410 m) to your stop.');
  await expect(rescue).toContainText('Walks near home follow mapped streets and paths (OpenStreetMap), not checked on the ground.');
});

test('Get me home keeps the straight-line wording when walks.json is missing', async ({ page }) => {
  const rescue = await openRescue(page, r => r.fulfill({ status: 404 }));
  await expect(rescue).toContainText('Gets off at Side St Near 30 St, 300 m from your stop in a straight line. Not a verified walk.');
  await expect(rescue).toContainText('Distances near home are straight lines between stops, not verified walking routes.');
});
