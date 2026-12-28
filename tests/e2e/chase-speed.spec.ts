import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { follow } from '../fixtures/chaseFollow';

// D133: the title, the bus's speed, its map, Intercept, then the next stops.
test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
const NOW = Date.parse('2026-11-04T07:20:00-05:00');

for (const lang of ['en', 'es'] as const) test(`the chase page shows the bus's speed, its map, then Intercept (${lang})`, async ({ page }) => {
  const bus = { meters: 500, at: NOW - 5_000 };
  const screen = await follow(page, lang, { moving: () => bus });
  const speed = screen.locator('.bus-check-speed');
  await expect(speed.locator('.bus-check-measuring')).toHaveCount(3);
  // 402 m in 30 seconds is 30 mph.
  for (let i = 1; i <= 4; i++) {
    bus.meters += 402.3; bus.at += 30_000;
    const answer = page.waitForResponse('**/v1/live?**');
    await page.clock.fastForward(30_000); await answer;
  }
  await expect(speed.locator('.bus-check-num').first()).toHaveText(/^30\smph/);
  await expect(speed).toContainText(lang === 'es' ? 'Velocidad ahora' : 'Moving now');
  await expect(speed.locator('.bus-check-measuring')).toHaveCount(0);
  const top = async (selector: string) => (await screen.locator(selector).first().boundingBox())!.y;
  const go = (await screen.getByRole('button', { name: lang === 'es' ? 'Interceptar' : 'Intercept', exact: true }).boundingBox())!.y;
  const order = [await top('h1'), await top('.bus-check-speed'), await top('.route-map'), go, await top('.follow-stop')];
  expect(order).toEqual([...order].sort((a, b) => a - b));
  await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.clock.resume();
  expect((await new AxeBuilder({ page }).include('.bus-check-speed').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([]);
});

test('a bus that stands still is stopped, and one that goes quiet shows no speed', async ({ page }) => {
  const bus = { meters: 500, at: NOW - 5_000 };
  const screen = await follow(page, 'en', { moving: () => bus });
  for (let i = 1; i <= 3; i++) {
    bus.at += 30_000;
    const answer = page.waitForResponse('**/v1/live?**');
    await page.clock.fastForward(30_000); await answer;
  }
  const speed = screen.locator('.bus-check-speed');
  await expect(speed).toContainText('Stopped now');
  await expect(speed.locator('.bus-check-num').first()).toHaveText(/^0\smph/);
  await page.clock.fastForward(5 * 60_000);
  await expect(speed).toHaveCount(0);
});

test('a newest report off the road shows no speed from the report before it', async ({ page }) => {
  const bus = { meters: 500, at: NOW - 5_000, offRoad: false };
  const screen = await follow(page, 'en', { moving: () => bus });
  const speed = screen.locator('.bus-check-speed');
  const report = async (offRoad: boolean) => {
    bus.meters += 402.3; bus.at += 30_000; bus.offRoad = offRoad;
    const answer = page.waitForResponse('**/v1/live?**');
    await page.clock.fastForward(30_000); await answer;
  };
  await report(false); await report(false);
  await expect(speed.locator('.bus-check-num').first()).toHaveText(/^30\smph/);
  await report(true);
  await expect(speed.locator('.bus-check-measuring')).toHaveCount(3);
  await report(false);
  await expect(speed.locator('.bus-check-num').first()).toHaveText(/^30\smph/);
});

test('the bus drives on along its road between two reports, and never backs up for a new one', async ({ page }) => {
  const bus = { meters: 500, at: NOW - 5_000 };
  const screen = await follow(page, 'en', { moving: () => bus });
  const map = screen.locator('.route-map');
  const place = async () => (await map.getAttribute('data-bus-at'))!.split(',').map(Number) as [number, number];
  const metersOn = (a: [number, number], b: [number, number]) => Math.hypot((b[0] - a[0]) * 111_320, (b[1] - a[1]) * 84_200);
  await expect(map).toHaveAttribute('data-bus-at', /./);
  await expect(map.locator('canvas.map-bus')).toBeVisible();
  const first = await place();
  let last = first, gone = 0;
  for (let i = 1; i <= 3; i++) {
    bus.meters += 402.3; bus.at += 30_000;
    const answer = page.waitForResponse('**/v1/live?**');
    await page.clock.fastForward(30_000); await answer;
    const steps: number[] = [];
    for (let s = 0; s < 6; s++) {
      await page.clock.fastForward(2_000);
      const next = await place();
      const on = metersOn(first, next);
      expect(on).toBeGreaterThanOrEqual(gone - 1);
      gone = Math.max(gone, on); last = next; steps.push(on);
    }
    // From the second report on it has a speed, and drives with no new report coming in.
    expect(steps[5]! - steps[0]!).toBeGreaterThan(20);
  }
  expect(metersOn(first, last)).toBeGreaterThan(1_000);
});
