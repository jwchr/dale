// The Charge tab is a module of its own (docs/CHARGERS.md, D132). This checks how the rest of Dale holds it, not what is in it.
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { strings } from '../../src/ui/i18n';
import { liveDataset, NOW } from '../helpers/liveBus';

const API = 'https://dale-live.test.workers.dev', t = strings.en, j = t.journey;
test.use({ serviceWorkers: 'block' });

async function open(page: Page, saved = true) {
  await page.clock.install({ time: NOW });
  await page.addInitScript(on => {
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang: 'en', skin: 'household' }));
    if (on) localStorage.setItem('arriba.favorites.v1.g2', JSON.stringify([{ id: 'first', fromStopId: '2', toStopId: '3', routeIds: [], label: 'My commute' }]));
  }, saved);
  await page.route(API + '/**', r => r.abort('failed'));
  await page.route(API + '/v1/schedule', r => r.fulfill({ json: liveDataset }));
  await page.goto('/?live=1');
  await expect(tab(page, j.busMode)).toHaveAttribute('aria-pressed', 'true');
}
const modes = (page: Page) => page.getByRole('navigation', { name: j.compare });
const tab = (page: Page, name: string) => modes(page).getByRole('button', { name, exact: true });
const find = (page: Page) => page.getByRole('button', { name: t.findStop, exact: true });

test('four tabs and Find a stop fit one row on every width, with the words where there is room', async ({ page }) => {
  await open(page);
  await expect(modes(page).getByRole('button')).toHaveText([j.busMode, j.trainMode, j.carMode, j.chargeMode]);
  for (const width of [1280, 480, 412, 390, 360, 320]) {
    await page.setViewportSize({ width, height: 780 });
    const boxes = await page.locator('.home-toolbar button').evaluateAll(all => all.map(b => { const r = b.getBoundingClientRect(); return { left: r.left, right: r.right, middle: r.top + r.height / 2, height: r.height, width: r.width, fits: b.scrollWidth <= b.clientWidth + 1 }; }));
    expect(boxes).toHaveLength(5);
    for (const [i, box] of boxes.entries()) {
      expect(Math.abs(box.middle - boxes[0]!.middle), `button ${i} at ${width}`).toBeLessThan(2);
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.fits, `button ${i} at ${width}`).toBe(true);
      if (i) expect(box.left).toBeGreaterThanOrEqual(boxes[i - 1]!.right - 1);
    }
    expect(boxes[4]!.width).toBeGreaterThanOrEqual(44);
    expect((await page.locator('.find-stop-words').boundingBox())!.width > 60, `words at ${width}`).toBe(width >= 480);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await page.clock.resume();
  expect((await new AxeBuilder({ page }).include('.home-toolbar').analyze()).violations).toEqual([]);
  await find(page).click();
  await expect(page.locator('.home-toolbar')).toHaveCount(0);
});

test('a rider with no saved stop still reads the words Find a stop', async ({ page }) => {
  await open(page, false);
  await expect(find(page)).toBeVisible();
  for (const width of [412, 390, 360, 320]) {
    await page.setViewportSize({ width, height: 780 });
    const words = (await page.locator('.find-stop-words').boundingBox())!;
    expect(words.width, `words at ${width}`).toBeGreaterThan(60);
    expect(words.height, `one line at ${width}`).toBeLessThan(30);
    const bus = (await tab(page, j.busMode).boundingBox())!, stop = (await find(page).boundingBox())!;
    if (width >= 360) expect(Math.abs(bus.y + bus.height / 2 - stop.y - stop.height / 2), `one row at ${width}`).toBeLessThan(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
});

test('the Charge tab opens, and phone Back returns to the bus page', async ({ page }) => {
  await open(page);
  await tab(page, j.chargeMode).focus(); await page.keyboard.press('Enter');
  await expect(tab(page, j.chargeMode)).toHaveAttribute('aria-pressed', 'true');
  await expect(find(page)).toHaveCount(0);
  await page.goBack();
  await expect(tab(page, j.busMode)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.dep').first()).toBeVisible();
});

test('a Charge tab that will not load says so and leaves Bus, Train and Car working', async ({ page }) => {
  let refused = 0;
  await page.route(/\/assets\/ChargeTab-[^/]+\.js/, r => { refused++; return r.abort('failed'); });
  await open(page);
  await tab(page, j.chargeMode).click();
  await expect(page.getByText(t.loadingSectionFailed, { exact: true })).toBeVisible();
  expect(refused).toBeGreaterThan(0);
  await tab(page, j.trainMode).click();
  await expect(page.getByRole('combobox', { name: j.station, exact: true })).toBeVisible();
  await tab(page, j.carMode).click();
  await expect(page.locator('.car-tab')).toBeVisible();
  await tab(page, j.busMode).click();
  await expect(page.locator('.dep').first()).toBeVisible();
  await expect(page.getByText(t.loadingSectionFailed, { exact: true })).toHaveCount(0);
});
