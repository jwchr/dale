import { expect, test, type Page } from '@playwright/test';
import { FLEET_PATH, type FleetPacket } from '../../src/domain/fleet';
import { strings, type Lang } from '../../src/ui/i18n';
import { liveMapStrings } from '../../src/ui/liveMapStrings';

const AT = Date.parse('2026-12-22T23:58:00Z');
const fleet: FleetPacket = {
  v: 1, source: 'NJ Transit', receivedAt: AT, sourceAt: AT,
  vehicles: [
    { key: 'mock-a', kind: 'bus', route: '165', lat: 40.93, lon: -74.03, at: AT },
    { key: 'mock-b', kind: 'bus', route: '163', lat: 40.88, lon: -74.14, at: AT },
    { key: 'mock-c', kind: 'lightrail', route: 'HBLR', lat: 40.79, lon: -74.01, at: AT },
  ],
};
const copy = {
  en: { open: 'Live map: every bus', title: 'Live map', nj: 'All NJ', count: /2 buses and 1 light rail car live · NJ Transit · newest\s6:58 PM\. Dots keep moving between reports; that part is an estimate\./ },
  es: { open: 'Mapa en vivo: todos los autobuses', title: 'Mapa en vivo', nj: 'Todo NJ', count: /2 autobuses y 1 vagón de tren ligero en vivo · NJ Transit · más reciente\s6:58\s*p\.\s*m\. Los puntos se siguen moviendo entre reportes; ese movimiento es una estimación\./ },
};

test.use({ serviceWorkers: 'block' });

async function openStats(page: Page, lang: Lang, status: number, packet = fleet) {
  const t = strings[lang];
  await page.addInitScript(lang => localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang, skin: 'household' })), lang);
  await page.route('**/*', route => new URL(route.request().url()).hostname === 'localhost' ? route.fallback() : route.abort());
  await page.route(url => url.pathname === '/v1/stats', route => route.fulfill({ json: { statsVersion: 1, state: 'off' } }));
  let requests = 0;
  await page.route(url => url.pathname === FLEET_PATH, route => {
    requests++;
    return status === 200 ? route.fulfill({ json: packet }) : route.fulfill({ status });
  });
  await page.goto('/?printed=1&now=2026-12-22T18:59');
  await page.getByRole('button', { name: t.dash.tabs.household, exact: true }).click();
  await page.locator('main').getByRole('button', { name: t.aboutSources, exact: true }).click();
  await page.getByRole('button', { name: t.stats.open, exact: true }).click();
  const entry = page.getByRole('button', { name: copy[lang].open, exact: true });
  await expect(entry).toBeVisible();
  expect(requests).toBe(0);
  await entry.click();
  await expect(page.getByRole('heading', { name: copy[lang].title, exact: true })).toBeVisible();
  return entry;
}

for (const lang of ['en', 'es'] as const) test(`opens from Stats and shows the live fleet count in ${lang}`, async ({ page }) => {
  const entry = await openStats(page, lang, 200);
  await expect(page.locator('.live-map').getByRole('status')).toHaveText(copy[lang].count);
  await expect(page.getByRole('region', { name: copy[lang].title }).locator('canvas')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Bergen', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const all = page.getByRole('button', { name: copy[lang].nj, exact: true });
  await all.click();
  await expect(all).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: strings[lang].back, exact: true }).click();
  await expect(entry).toBeFocused();
  await expect(page.locator('#dale-stats').getByRole('heading', { name: strings[lang].stats.title, exact: true })).toBeVisible();
});

test('shows no live vehicles on a 404 and a usable message without WebGL', async ({ page }) => {
  await page.addInitScript(() => {
    const context = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...options: unknown[]) {
      return type.startsWith('webgl') || type === 'experimental-webgl' ? null : Reflect.apply(context, this, [type, ...options]);
    } as typeof context;
  });
  const entry = await openStats(page, 'en', 404);
  await expect(page.locator('.live-map').getByRole('status')).toHaveText('No live vehicles right now.');
  await expect(page.locator('.live-map').getByRole('note')).toContainText("The map can't load right now");
  await expect(page.getByRole('button', { name: 'Try the map again', exact: true })).toBeVisible();
  await page.getByRole('button', { name: strings.en.back, exact: true }).click();
  await expect(entry).toBeVisible();
});

test('tapping a bus shows its route, the source and how old NJ Transit\'s update is', async ({ page }) => {
  // The map opens centered on this point, so the dot sits at the middle of the canvas.
  const one: FleetPacket = { ...fleet, vehicles: [{ key: 'mock-mid', kind: 'bus', route: '165', lat: 40.89, lon: -74.05, at: AT }] };
  await openStats(page, 'en', 200, one);
  const canvas = page.getByRole('region', { name: 'Live map' }).locator('canvas');
  const picked = page.locator('.live-map-picked');
  await expect(picked).toHaveCount(0);
  await expect(async () => {
    await canvas.click({ position: { x: (await canvas.boundingBox())!.width / 2 + 6, y: (await canvas.boundingBox())!.height / 2 + 6 } });
    await expect(picked).toHaveText(/^Bus 165 · NJ Transit update \d+ seconds ago$/, { timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  // The follow panel covers the bottom of the map, so the empty spot to tap is near the top.
  await canvas.click({ position: { x: 12, y: 60 } });
  await expect(picked).toHaveCount(0);
  // "Stop following" lets the bus go too, and the panel leaves with it.
  await expect(async () => {
    await canvas.click({ position: { x: (await canvas.boundingBox())!.width / 2 + 6, y: (await canvas.boundingBox())!.height / 2 + 6 } });
    await expect(picked).toHaveCount(1, { timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await expect(page.locator('.live-map-speed')).toHaveText(liveMapStrings.en.unmeasured);
  await page.getByRole('button', { name: liveMapStrings.en.stop, exact: true }).click();
  await expect(picked).toHaveCount(0);
});
