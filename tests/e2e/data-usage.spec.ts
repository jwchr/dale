import { expect, test } from '@playwright/test';
import { liveDataset, NOW } from '../helpers/liveBus';

import { FEED_RULES } from '../../worker/data-checks';
const FEEDS = Object.keys(FEED_RULES);
const API = 'https://dale-live.test.workers.dev';
// Made-up numbers in the shape of the Worker's public /v1/collection answer.
const collection = {
  collection: {
    startedAt: NOW - 24 * 864e5,
    archive: { reservedBytes: 18_500_000_000, reason: 'ready',
      // Counting began six days ago: a whole day is known, the week and the month are still filling up.
      saved: { day: { bytes: 2_600_000_000, since: NOW - 864e5 }, week: { bytes: 15_400_000_000, since: NOW - 6 * 864e5 }, month: { bytes: 15_400_000_000, since: NOW - 6 * 864e5 } } },
    rawArchive: {
      reason: 'ready',
      hoursUTC: [{ hour: '2026-11-04T12', feeds: { getVehiclePositions: { count: 40, rawBytes: 9_000_000, gzipBytes: 3_000_000 } } }],
      records: { getVehiclePositions: { at: NOW - 60_000, records: 512 }, 'rail-getVehiclePositions': { at: NOW - 20 * 60_000, records: 30 } },
    },
    // Every feed checked ok except bus predictions; PATH alerts left unchecked.
    dataChecks: { at: NOW - 30_000, flags: ['busdv-repeats', 'river-line-low'], feeds: Object.fromEntries(FEEDS.filter(k => k !== 'traffic-poll/pathAlerts').map(k => [k, k === 'getTripUpdates' ? 'no-answer' : 'ok'])) },
  },
  arrivalConfidence: { arrivals: 900 },
};
// /v1/status: bus GPS fine, arrival predictions stale.
const status = { v: 1, vehicles: { state: 'ok' }, updates: { state: 'stale' } };

for (const lang of ['en', 'es'] as const) test(`About & sources shows everything we record from the Worker's own numbers (${lang})`, async ({ page }) => {
  await page.addInitScript(lang => localStorage.setItem('arriba.settings.v1', JSON.stringify({ skin: 'household', lang, theme: 'light' })), lang);
  await page.clock.install({ time: NOW });
  await page.route(API + '/v1/schedule', route => route.fulfill({ json: liveDataset }));
  await page.route(API + '/v1/departures?**', route => route.abort('failed'));
  await page.route(API + '/v1/geometry?**', route => route.abort('failed'));
  let calls = 0;
  await page.route(API + '/v1/collection', route => { calls++; return route.fulfill({ json: collection }); });
  await page.route(API + '/v1/status', route => route.fulfill({ json: status }));
  await page.goto('/?live=1');
  const es = lang === 'es';
  await page.getByRole('navigation', { name: es ? 'Principal' : 'Main' }).getByRole('button', { name: es ? 'Ajustes' : 'Settings', exact: true }).click();
  await page.locator('main').getByRole('button', { name: es ? 'Acerca de Dale! y sus fuentes' : 'About & sources', exact: true }).click();
  const open = page.getByRole('button', { name: es ? 'Ver todo lo que guardamos' : 'See everything we record' });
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
  // How much was saved lately; a count still filling up says when it began.
  await expect(page_.getByRole('row', { name: es ? /^Últimas 24 horas ?2.6 GB$/ : /^Last 24 hours ?2.6 GB$/ })).toBeVisible();
  await expect(page_.getByRole('row', { name: es ? 'Últimos 7 días' : 'Last 7 days' })).toContainText(new RegExp(`${es ? 'Contado desde' : 'Counted since'} .*29.*15\\.4 GB`));
  await expect(page_.getByRole('row', { name: es ? 'Últimos 30 días' : 'Last 30 days' })).toHaveCount(0); // it would repeat the week's number
  await expect(page_.getByRole('row', { name: es ? /^Mes, estimado ?78.0 GB$/ : /^Month, estimated ?78.0 GB$/ })).toBeVisible(); // 30 times the last 24 hours
  // Health: the five plain checks, each working or named in plain words.
  const checks = page_.getByRole('status');
  await expect(checks).toContainText(es ? '1 problema' : '1 problem');
  await expect(checks.getByRole('listitem')).toHaveCount(5);
  await expect(checks.getByRole('listitem').filter({ hasText: es ? 'GPS de autobuses' : 'Bus GPS' })).toContainText(es ? 'Funciona' : 'Working');
  await expect(checks.getByRole('listitem').filter({ hasText: es ? 'Horarios previstos' : 'Arrival predictions' })).toContainText(es ? 'No funciona: sin datos nuevos en 2 minutos' : 'Not working: no new data in 2 minutes');
  await expect(checks).toContainText(es ? 'Revisado' : 'Checked');
  // Every source: one problem named with its reason, the unchecked item grey, the Worker's warning in words.
  const health = page_.locator('.card', { hasText: es ? 'Cada fuente' : 'Every source' });
  await expect(health).toContainText(es ? '1 problema' : '1 problem');
  await expect(health).toContainText(es ? 'Llegan 40 de 42 tipos de datos (1 aún sin revisar)' : '40 of 42 kinds of data coming in (1 not checked yet)');
  await expect(health.getByRole('listitem').filter({ hasText: es ? 'Horarios previstos de llegada' : 'Predicted arrival times' })).toContainText(es ? 'No responde' : 'Not answering');
  await expect(health).toContainText(es ? 'NJ Transit envía el GPS de menos trenes de River Line' : 'NJ Transit is sending GPS for fewer River Line trains');
  await expect(health.locator('.health-list').last().locator('li')).toHaveCount(1);
  // Every source has a card, and each item shows its light word and newest count.
  for (const name of es ? ['Autobuses de NJ Transit', 'Trenes de NJ Transit', 'Tren ligero de NJ Transit', 'Port Authority', '511NJ', 'Servicio Meteorológico Nacional'] : ['NJ Transit buses', 'NJ Transit trains', 'NJ Transit light rail', 'Port Authority', '511NJ', 'National Weather Service'])
    await expect(page_.locator('.source-title', { hasText: new RegExp(`^${name}$`) })).toBeVisible();
  const gps = page_.locator('.health-list li', { hasText: es ? 'Ubicación GPS de autobuses' : 'Bus GPS locations' }).first();
  await expect(gps).toContainText(es ? 'Recibiendo' : 'Receiving');
  await expect(gps).toContainText('512');
  await expect(page_.locator('.health-list li', { hasText: es ? 'Avisos de PATH' : 'PATH alerts' })).toContainText(es ? 'Aún no revisado' : 'Not checked yet');
  await expect(page_).toContainText(es ? 'N/D' : 'N/A'); // numbers the Worker does not keep yet are never guessed
  await expect(page_).not.toContainText(es ? 'cancelado' : 'cancel');
});

test('About & sources says it could not read the status when the Worker answer is broken', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('arriba.settings.v1', JSON.stringify({ skin: 'household', lang: 'en', theme: 'light' })));
  await page.clock.install({ time: NOW });
  await page.route(API + '/v1/schedule', route => route.fulfill({ json: liveDataset }));
  await page.route(API + '/v1/departures?**', route => route.abort('failed'));
  await page.route(API + '/v1/geometry?**', route => route.abort('failed'));
  await page.route(API + '/v1/collection', route => route.fulfill({ json: { collection: { rawArchive: { hoursUTC: [] } } } }));
  await page.route(API + '/v1/status', route => route.abort('failed'));
  await page.goto('/?live=1');
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Settings', exact: true }).click();
  await page.locator('main').getByRole('button', { name: 'About & sources', exact: true }).click();
  await page.getByRole('button', { name: 'See everything we record' }).click();
  await expect(page.getByText('Could not read the status.')).toBeVisible();
  // The five checks stay on screen and say they could not check, never a guess (CodeRabbit on #391).
  const checks = page.locator('.data-usage').getByRole('status');
  await expect(checks).toContainText('Not all checked');
  await expect(checks.getByRole('listitem').filter({ hasText: 'Could not check' })).toHaveCount(5);
  await expect(page.locator('.data-usage')).not.toContainText('Every source');
});

for (const { name, phoneOff, savedAgo, light } of [
  { name: '15 minutes fast', phoneOff: 15 * 60_000, savedAgo: 30_000, light: 'Working' },
  { name: '15 minutes slow', phoneOff: -15 * 60_000, savedAgo: 12 * 60_000, light: 'Not working: nothing saved in the last 10 minutes' },
]) test(`the saving light goes by the server's clock on a phone ${name}`, async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('arriba.settings.v1', JSON.stringify({ skin: 'household', lang: 'en', theme: 'light' })));
  await page.clock.install({ time: NOW + phoneOff });
  await page.route(API + '/v1/schedule', route => route.fulfill({ json: liveDataset }));
  await page.route(API + '/v1/departures?**', route => route.abort('failed'));
  await page.route(API + '/v1/geometry?**', route => route.abort('failed'));
  const { rawArchive } = collection.collection;
  await page.route(API + '/v1/collection', route => route.fulfill({
    json: { ...collection, collection: { ...collection.collection, rawArchive: { ...rawArchive, lastSavedAt: NOW - savedAgo } } },
    headers: { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'x-dale-answered-at', 'x-dale-answered-at': String(NOW) },
  }));
  await page.route(API + '/v1/status', route => route.fulfill({ json: status }));
  await page.goto('/?live=1');
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Settings', exact: true }).click();
  await page.locator('main').getByRole('button', { name: 'About & sources', exact: true }).click();
  await page.getByRole('button', { name: 'See everything we record' }).click();
  await expect(page.locator('.data-usage').getByRole('status').getByRole('listitem').filter({ hasText: 'Saving raw data' })).toHaveText(new RegExp(`${light}$`));
});
