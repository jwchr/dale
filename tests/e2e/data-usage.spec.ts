import { expect, test } from '@playwright/test';
import { liveDataset, NOW } from '../helpers/liveBus';

const API = 'https://dale-live.test.workers.dev';
// Made-up numbers in the shape of the Worker's public /v1/collection answer.
const collection = {
  collection: {
    startedAt: NOW - 24 * 864e5,
    archive: { reservedBytes: 18_500_000_000 },
    rawArchive: {
      hoursUTC: [{ hour: '2026-11-04T12', feeds: { getVehiclePositions: { count: 40, rawBytes: 9_000_000, gzipBytes: 3_000_000 } } }],
      records: { getVehiclePositions: { at: NOW - 60_000, records: 512 }, 'rail-getVehiclePositions': { at: NOW - 20 * 60_000, records: 30 } },
    },
  },
};

for (const lang of ['en', 'es'] as const) test(`Settings shows everything we record from the Worker's own numbers (${lang})`, async ({ page }) => {
  await page.addInitScript(lang => localStorage.setItem('arriba.settings.v1', JSON.stringify({ skin: 'household', lang, theme: 'light' })), lang);
  await page.clock.install({ time: NOW });
  await page.route(API + '/v1/schedule', route => route.fulfill({ json: liveDataset }));
  await page.route(API + '/v1/departures?**', route => route.abort('failed'));
  await page.route(API + '/v1/geometry?**', route => route.abort('failed'));
  let calls = 0;
  await page.route(API + '/v1/collection', route => { calls++; return route.fulfill({ json: collection }); });
  await page.goto('/?live=1');
  const es = lang === 'es';
  await page.getByRole('navigation', { name: es ? 'Principal' : 'Main' }).getByRole('button', { name: es ? 'Hogar' : 'Household', exact: true }).click();
  const open = page.getByRole('button', { name: es ? 'Ver todo lo que grabamos' : 'See everything we record' });
  await expect(open).toHaveAttribute('aria-expanded', 'false');
  expect(calls).toBe(0); // nothing is fetched until the rider asks
  await open.click();
  await expect(open).toHaveAttribute('aria-expanded', 'true');
  const page_ = page.locator('.data-usage');
  await expect(page_.getByRole('row', { name: es ? /^Autobuses reportando.*512$/ : /^Buses reporting.*512$/ })).toBeVisible();
  // A feed that stopped saving 20 minutes ago keeps its own time and is not shown as "right now".
  await expect(page_.getByRole('row', { name: es ? /^Trenes reportando.*Último guardado.*N\/D$/ : /^Trains reporting.*Last saved.*N\/A$/ })).toBeVisible();
  await expect(page_).toContainText('18.5 GB');
  await expect(page_).toContainText(es ? 'en 24 días' : 'in 24 days');
  await expect(page_).toContainText(es ? 'Autobuses de NJ Transit (todo el estado)' : 'NJ Transit buses (statewide)');
  await expect(page_).toContainText(es ? 'N/D' : 'N/A'); // numbers the Worker does not keep yet are never guessed
  await expect(page_).not.toContainText(es ? 'cancelado' : 'cancel');
});

test('Settings says it could not read the status when the Worker answer is broken', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('arriba.settings.v1', JSON.stringify({ skin: 'household', lang: 'en', theme: 'light' })));
  await page.clock.install({ time: NOW });
  await page.route(API + '/v1/schedule', route => route.fulfill({ json: liveDataset }));
  await page.route(API + '/v1/departures?**', route => route.abort('failed'));
  await page.route(API + '/v1/geometry?**', route => route.abort('failed'));
  await page.route(API + '/v1/collection', route => route.fulfill({ json: { collection: { rawArchive: { hoursUTC: [] } } } }));
  await page.goto('/?live=1');
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Household', exact: true }).click();
  await page.getByRole('button', { name: 'See everything we record' }).click();
  await expect(page.getByText('Could not read the status.')).toBeVisible();
  await expect(page.locator('.data-usage')).toHaveCount(0);
});
