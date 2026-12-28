// The Charge tab is a module of its own (docs/CHARGERS.md, D132). This checks how the rest of Dale holds it, not what is in it: charge-tab.spec.ts does that.
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { strings } from '../../src/ui/i18n';
import { liveDataset, NOW } from '../helpers/liveBus';

const API = 'https://dale-live.test.workers.dev', t = strings.en, j = t.journey;
test.use({ serviceWorkers: 'block' });

/** The phone picks the font; Verdana, or DejaVu Sans on GitHub's machines, is about the widest it could be. */
const fonts = ['', 'Verdana, "DejaVu Sans"'];
async function open(page: Page, saved = true, font = '') {
  await page.clock.install({ time: NOW });
  await page.addInitScript(on => {
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang: 'en', skin: 'household' }));
    if (on) localStorage.setItem('arriba.favorites.v1.g2', JSON.stringify([{ id: 'first', fromStopId: '2', toStopId: '3', routeIds: [], label: 'My commute' }]));
  }, saved);
  await page.route(API + '/**', r => r.abort('failed'));
  await page.route(API + '/v1/schedule', r => r.fulfill({ json: liveDataset }));
  await page.goto('/?live=1');
  await expect(tab(page, j.busMode)).toHaveAttribute('aria-pressed', 'true');
  if (font) await page.addStyleTag({ content: `body { font-family: ${font} !important }` });
}
const modes = (page: Page) => page.getByRole('navigation', { name: j.compare });
const tab = (page: Page, name: string) => modes(page).getByRole('button', { name, exact: true });
const find = (page: Page) => page.getByRole('button', { name: t.findStop, exact: true });

for (const font of fonts) test(`five tabs and Find a stop fit one row on every width, with the words where there is room${font && ', in a wide font'}`, async ({ page }) => {
  await open(page, true, font);
  await expect(modes(page).getByRole('button')).toHaveText([j.busMode, j.trainMode, j.carMode, j.chargeMode, j.mapMode]);
  for (const width of [1280, 640, 480, 412, 390, 384, 360, 320]) {
    await page.setViewportSize({ width, height: 780 });
    const boxes = await page.locator('.home-toolbar button').evaluateAll(all => all.map(b => { const r = b.getBoundingClientRect(); return { left: r.left, right: r.right, middle: r.top + r.height / 2, height: r.height, width: r.width, fits: b.scrollWidth <= b.clientWidth + 1 }; }));
    expect(boxes).toHaveLength(6);
    for (const [i, box] of boxes.entries()) {
      expect(Math.abs(box.middle - boxes[0]!.middle), `button ${i} at ${width}`).toBeLessThan(2);
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.fits, `button ${i} at ${width}`).toBe(true);
      if (i) expect(box.left).toBeGreaterThanOrEqual(boxes[i - 1]!.right - 1);
    }
    expect(boxes[5]!.width).toBeGreaterThanOrEqual(44);
    expect((await page.locator('.find-stop-words').boundingBox())!.width > 60, `words at ${width}`).toBe(width >= 640);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await page.clock.resume();
  expect((await new AxeBuilder({ page }).include('.home-toolbar').analyze()).violations).toEqual([]);
  await find(page).click();
  await expect(page.locator('.home-toolbar')).toHaveCount(0);
});

for (const font of fonts) test(`a rider with no saved stop still reads the words Find a stop where they fit${font && ', in a wide font'}`, async ({ page }) => {
  await open(page, false, font);
  await expect(find(page)).toBeVisible();
  for (const width of [412, 390, 360, 320]) {
    await page.setViewportSize({ width, height: 780 });
    const words = (await page.locator('.find-stop-words').boundingBox())!;
    // Beside five tabs the words take two lines; on the narrowest phones the magnifier stands in.
    if (width >= 360) { expect(words.width, `words at ${width}`).toBeGreaterThan(28); expect(words.height, `two lines at ${width}`).toBeLessThan(44); }
    else expect((await find(page).boundingBox())!.width, `magnifier at ${width}`).toBe(44);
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
  // The tab credits its own sources, so Dale's line under it names no NJ Transit data.
  await expect(page.locator('footer.foot > span').first()).toHaveText(t.footerCharge);
  await page.goBack();
  await expect(tab(page, j.busMode)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.dep').first()).toBeVisible();
});

test('About & sources says what the Charge tab sends, and the icons wait for the tab', async ({ page, request }) => {
  await open(page);
  await page.locator('footer.foot').getByRole('button', { name: t.aboutSources }).click();
  await expect(page.getByText(t.chargePrivacy)).toBeVisible();
  // The service worker's second list is what every phone downloads at install.
  const lists = [...(await (await request.get('/sw.js')).text()).matchAll(/\[((?:"assets\/[^"]+",?)+)\]/g)].map(m => m[1]!);
  expect(lists).toHaveLength(2);
  expect(lists[0]).toContain('assets/logos-');
  expect(lists[1]).toContain('assets/ChargeTab-');
  expect(lists[1]).not.toContain('assets/logos-');
});
