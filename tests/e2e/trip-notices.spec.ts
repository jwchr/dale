import { devices, expect, test, type Page } from '@playwright/test';
import type { LatestItem, LatestResponse } from '../../src/domain/latestReadings';
import { strings, type Lang } from '../../src/ui/i18n';

const api = 'https://dale-live.test.workers.dev';
const now = Date.parse('2026-11-04T12:50:00Z'); // 7:50 AM Eastern
const tunnel = (travelDirection: string, routeTravelTime: number): LatestItem =>
  ({ crossingDisplayName: 'Lincoln Tunnel', travelDirection, routeTravelTime, routeTravelTimeHist: 9, timeStamp: '7:48 AM', isDataAvailable: true, isCrossingClosed: false });
const detour = 'Bus Detour for Route No. 165 in Hackensack – Monday, November 9, 2026';
const stops = 'Bus Route Nos. 165 & 168: Stop Relocated – Effective Monday, November 2, 2026';
const notice = (line: string, description: string): LatestItem =>
  ({ title: `BUS ${line} - Nov 02, 2026 09:00:00 AM`, description, pubDate: 'Nov 02, 2026 09:00:00 AM', link: 'https://www.njtransit.com/node/1' });
const latest = (notices: LatestItem[]): LatestResponse => ({ v: 1, at: now, sources: [
  { name: 'crossingTimes', group: 'crossings', agency: 'Port Authority', receivedAt: now - 60_000, items: [tunnel('ToNY', 31), tunnel('ToNJ', 6)] },
  { name: 'njtBusAdvisories', group: 'transit-notices', agency: 'NJ Transit', receivedAt: now - 60_000, items: notices },
] });
test.use({ ...devices['Pixel 7'], viewport: { width: 390, height: 820 }, serviceWorkers: 'block' });

async function open(page: Page, answer: () => LatestResponse | null, lang: Lang = 'en') {
  await page.addInitScript(lang => {
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ skin: 'household', lang, theme: 'light' }));
    if (!localStorage.getItem('arriba.favorites.v1')) localStorage.setItem('arriba.favorites.v1', JSON.stringify([
      { id: 'f1', label: 'Work', fromStopId: 'N19', toStopId: 'PABT', routeIds: [] }]));
  }, lang);
  await page.route('**/*', route => new URL(route.request().url()).hostname === 'localhost' ? route.continue() : route.abort());
  await page.route(api + '/v1/latest', route => {
    const json = answer();
    return route.fulfill({ status: json ? 200 : 503, headers: { 'access-control-allow-origin': '*' }, json: json ?? { error: 'synthetic' } });
  });
  await page.goto('/?printed=1&now=2026-11-04T07:50');
  await expect(page.locator('article[data-favorite-id] .dep').first()).toBeVisible();
}

for (const lang of ['en', 'es'] as const) test(`saved trip shows its lines' notices and the tunnel its way in ${lang}`, async ({ page }) => {
  const es = lang === 'es';
  await open(page, () => latest([notice('168', stops), notice('165', stops), notice('165', detour), notice('199', 'Route 199 only')]), lang);
  const box = page.locator('.trip-notices'), summary = box.locator('summary');
  await expect(summary).toHaveText(es ? '2 avisos de NJ Transit, 1 sobre un desvío' : '2 NJ Transit notices, 1 about a detour');
  await expect(box.locator('.trip-tunnel')).toHaveText(es ? 'Lincoln Tunnel + hélice hacia NY · 31 min (normalmente 9) Port Authority, 7:48 a. m. ↻. Actualizar' : 'Lincoln Tunnel + helix to NY · 31 min (usually 9) Port Authority, 7:48 AM ↻. Refresh');
  expect((await box.locator('.trip-tunnel').boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect((await summary.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expect(box.getByRole('link').first()).toBeHidden();
  await summary.focus();
  await page.keyboard.press('Enter');
  await expect(box.locator('li > a > [lang="en"]')).toHaveText([detour, stops]); // NJ Transit's words, detour first
  await expect(box.getByRole('link').first()).toHaveAttribute('href', 'https://www.njtransit.com/node/1');
  await expect(box).toContainText(es ? 'Publicado el 2 nov 2026' : 'Posted Nov 2, 2026');
  await expect(box).toContainText(strings[lang].notRealTime);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

  await page.getByRole('button', { name: es ? /Nueva Jersey/ : /New Jersey/ }).first().click();
  await expect(box.locator('.trip-tunnel')).toContainText(es ? 'hacia NJ · 6 min' : 'to NJ · 6 min');
});

test('nothing to say, or no answer, shows no line and never claims there are no notices', async ({ page }) => {
  let answer: LatestResponse | null = latest([notice('199', 'Route 199 only')]), reads = 0;
  await open(page, () => { reads++; return answer; });
  await expect(page.locator('.trip-tunnel')).toBeVisible();
  await expect(page.locator('.trip-notice-list')).toHaveCount(0);
  expect(reads).toBe(1);
  answer = latest([notice('165', detour)]);
  await page.reload();
  await expect(page.locator('.trip-notices summary')).toHaveText('NJ Transit detour notice for the 165');
  answer = null;
  await page.reload();
  await expect(page.locator('article[data-favorite-id] .dep').first()).toBeVisible();
  await expect.poll(() => reads).toBe(3);
  await expect(page.locator('.trip-notices')).toHaveCount(0);
});

test('a tap on the tunnel line asks again, says so, and keeps the last reading when the answer fails', async ({ page }) => {
  let min = 31, reads = 0, answers = true, release: () => void = () => {};
  await page.clock.install();
  await open(page, () => null);
  await page.route(api + '/v1/latest', async route => {
    if (reads++) await new Promise<void>(go => { release = go; });
    const json = latest([]);
    json.sources[0]!.items = [tunnel('ToNY', min)];
    await route.fulfill({ status: answers ? 200 : 503, headers: { 'access-control-allow-origin': '*' }, json });
  });
  await page.reload();
  const line = page.locator('.trip-tunnel');
  await expect(line).toContainText('31 min');
  min = 12;
  await line.click();
  await expect(line).toContainText('31 min (usually 9) Port Authority, checking…');
  release();
  await expect(line).toContainText('12 min (usually 9) Port Authority, 7:48 AM');
  expect(reads).toBe(2);
  answers = false;
  await line.click();
  await expect(line).toContainText('checking…');
  release();
  await expect(line).toContainText('12 min (usually 9) Port Authority, 7:48 AM, check failed');
  await expect(page.getByRole('status').filter({ hasText: 'check failed' })).toHaveCount(1);
  // Dale's own next read is silent even after a failed tap; one that works clears the message (Codex, #601).
  await page.clock.runFor(5 * 60_000 + 1000);
  await expect.poll(() => reads).toBe(4);
  await expect(line).toContainText('7:48 AM, check failed');
  answers = true;
  release();
  await expect(line).toHaveText(/7:48 AM\s↻\. Refresh$/);
  await expect(page.getByRole('status').filter({ hasText: '7:48 AM' })).toHaveCount(0);
  await line.click();
  await expect(line).toContainText('checking…');
  release();
  await expect(line).toHaveText(/7:48 AM\s↻\. Refresh$/);
  // Later reads on their own never say they are checking.
  await page.clock.runFor(5 * 60_000 + 1000);
  await expect.poll(() => reads).toBe(6);
  await expect(line).not.toContainText('checking');
  release();
});
