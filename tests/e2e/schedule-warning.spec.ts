// What Dale says about a saved schedule while the server answers slowly, not at all, or with a newer one.
import { createHash } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { liveDataset } from '../helpers/liveBus';

test.use({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce', serviceWorkers: 'block' });

const API = 'https://dale-live.test.workers.dev';
const NOW = Date.parse('2026-11-04T07:25:00-05:00');
const SLOW = 'The network is slow or down. Showing the schedule saved 11/4/2026, 7:25 AM.';
const NEWER = 'A newer schedule is ready. Close and reopen Dale! to use it now.';
const body = (feedVersion: string) => JSON.stringify({ ...liveDataset, meta: { ...liveDataset.meta, feedVersion } });

/** Opens Dale once so the phone saves the first schedule, then hands back the server's switches. */
async function savedOnce(page: Page) {
  const server = { schedule: body('old-1'), versionDelay: 0, up: true, downloads: 0 };
  await page.clock.install({ time: NOW });
  await page.route(API + '/**', async route => {
    const path = new URL(route.request().url()).pathname, headers = { 'access-control-allow-origin': '*' };
    if (!server.up) return; // never answers
    if (path === '/v1/schedule') { server.downloads++; return route.fulfill({ body: server.schedule, contentType: 'application/json', headers }); }
    if (path === '/v1/schedule-version') {
      const version = createHash('sha256').update(server.schedule).digest('hex');
      if (server.versionDelay) await new Promise(done => setTimeout(done, server.versionDelay));
      return route.fulfill({ json: { v: 1, version }, headers }).catch(() => { /* the page moved on */ });
    }
    return route.fulfill({ status: 404, headers });
  });
  await page.goto('/?live=1');
  await expect(page.getByRole('navigation').first()).toBeVisible();
  await expect.poll(() => page.evaluate(async () => (await (await caches.open('dale-live-schedule-v1')).keys()).length)).toBe(1);
  expect(server.downloads).toBe(1);
  return server;
}
/** Every status line shown from now on, across reloads, however briefly. */
async function recordLines(page: Page) {
  const lines: string[] = [];
  await page.exposeFunction('sawLine', (line: string) => { lines.push(line); });
  await page.addInitScript(() => {
    new MutationObserver(() => {
      const line = document.querySelector('.status-line')?.textContent;
      if (line) (window as unknown as { sawLine: (s: string) => void }).sawLine(line);
    }).observe(document, { childList: true, subtree: true, characterData: true });
  });
  return lines;
}
const usedVersion = (page: Page) => page.evaluate(async () => (await (await (await caches.open('dale-live-schedule-v1')).matchAll())[0]!.json()).meta.feedVersion as string);

test('a server that needs a second is not called a slow network', async ({ page }) => {
  const server = await savedOnce(page), lines = await recordLines(page);
  server.versionDelay = 1_500;
  const answered = page.waitForResponse(API + '/v1/schedule-version');
  await page.reload();
  await expect(page.getByRole('navigation').first()).toBeVisible();
  await answered;
  await page.clock.fastForward(10_000);
  await page.waitForTimeout(200);
  expect(lines).toEqual([]);
  expect(server.downloads).toBe(1);
});

test('a network that does not answer gets the warning, and it goes away once the server confirms the schedule', async ({ page }) => {
  const server = await savedOnce(page);
  server.up = false;
  await page.reload();
  await expect(page.locator('.status-line')).toHaveText(SLOW, { timeout: 10_000 });
  server.up = true;
  await page.clock.fastForward(61_000);
  await page.clock.fastForward(61_000);
  await expect(page.locator('.status-line')).toHaveCount(0);
  expect(server.downloads).toBe(1);
});

test('an untouched page switches to a newer schedule by itself, with no slow-network warning', async ({ page }) => {
  const server = await savedOnce(page), lines = await recordLines(page);
  let loads = 0;
  page.on('load', () => { loads++; });
  server.schedule = body('new-2'); server.versionDelay = 1_200;
  await page.reload();
  await expect.poll(() => loads).toBe(2);
  await expect(page.getByRole('navigation').first()).toBeVisible();
  expect(await usedVersion(page)).toBe('new-2');
  await page.waitForTimeout(1_500); // the second opening's own check
  expect(loads).toBe(2);
  expect(server.downloads).toBe(2);
  expect(lines.filter(line => line === SLOW)).toEqual([]);
});

test('a page in use is not reloaded: it says a newer schedule is ready', async ({ page }) => {
  const server = await savedOnce(page);
  let loads = 0;
  page.on('load', () => { loads++; });
  server.schedule = body('new-2'); server.versionDelay = 1_500;
  await page.reload();
  await expect(page.getByRole('navigation').first()).toBeVisible();
  await page.mouse.click(5, 5);
  await expect(page.locator('.status-line')).toHaveText(NEWER);
  // Its own background: plain text here is unreadable on the photo behind the page.
  await expect(page.locator('.status-line')).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  expect(loads).toBe(1);
  await page.screenshot({ path: test.info().outputPath('newer.png') });
});

/** The phone is full: the browser refuses to keep a schedule, on this page and after a reload. */
const fullPhone = (page: Page) => page.addInitScript(() => {
  Cache.prototype.put = () => Promise.reject(new DOMException('full', 'QuotaExceededError'));
});

test('a full phone is told the newer schedule could not be saved, not that the network is slow', async ({ page }) => {
  const server = await savedOnce(page), lines = await recordLines(page);
  await fullPhone(page);
  server.schedule = body('new-2'); server.versionDelay = 1_500;
  await page.reload();
  await expect(page.locator('.status-line')).toHaveText('A newer schedule came in, but this phone could not save it. Showing the one saved 11/4/2026. If the phone is full, free up space, then reopen Dale!');
  expect(await usedVersion(page)).toBe('old-1');
  expect(lines.filter(line => line === SLOW)).toEqual([]);
  await page.screenshot({ path: test.info().outputPath('full.png') });
});

test('a full phone still opens the current schedule, and is told it was not saved', async ({ page }) => {
  const server = await savedOnce(page);
  await fullPhone(page);
  server.schedule = body('new-2');
  await page.reload();
  await expect(page.locator('.status-line')).toHaveText('Dale! can’t save the bus schedule on this phone, so it needs a connection each time it opens. A full phone or private browsing can cause this.');
  expect(await usedVersion(page)).toBe('old-1');
});
