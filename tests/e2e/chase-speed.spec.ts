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
  // Every place drawn, those around a new report included: the bus must not hop back between two looks at it.
  await map.evaluate(node => {
    const seen: string[] = []; (window as unknown as { busSeen: string[] }).busSeen = seen;
    new MutationObserver(() => { const v = (node as HTMLElement).dataset.busAt; if (v && seen.at(-1) !== v) seen.push(v); })
      .observe(node, { attributes: true, attributeFilter: ['data-bus-at'] });
  });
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
  const drawn = (await page.evaluate(() => (window as unknown as { busSeen: string[] }).busSeen)).map(v => metersOn(first, v.split(',').map(Number) as [number, number]));
  expect(drawn.length).toBeGreaterThan(12);
  drawn.forEach((on, i) => expect(on).toBeGreaterThanOrEqual((drawn[i - 1] ?? 0) - 1));
  // The same place again: it has stopped, and while it settles there the page still says the place is an estimate.
  bus.at += 30_000;
  const answer = page.waitForResponse('**/v1/live?**');
  await page.clock.fastForward(30_000); await answer;
  await expect(screen.locator('.follow-map')).toContainText('Dale!’s estimate between reports');
  await page.clock.fastForward(2_000);
  await expect(screen.locator('.follow-map')).toContainText('Dale!’s estimate between reports');
});

test('asks again after 10 seconds until a second report gives the bus a speed, then every 30', async ({ page }) => {
  const bus = { meters: 500, at: NOW - 5_000 };
  let asked = 0;
  page.on('request', r => { if (r.url().includes('/v1/live?')) asked++; });
  await follow(page, 'en', { moving: () => bus });
  expect(asked).toBe(1);
  bus.meters += 402.3; bus.at += 30_000;
  const answer = page.waitForResponse('**/v1/live?**');
  await page.clock.fastForward(26_000); await answer;
  await expect(page.locator('.bus-check-speed .bus-check-num').first()).toHaveText(/^30\smph/);
  await page.clock.fastForward(20_000);
  expect(asked).toBe(2);
  const next = page.waitForResponse('**/v1/live?**');
  await page.clock.fastForward(11_000); await next;
  expect(asked).toBe(3);
});

// Sweep, Dec 28, 2026: at two minutes with no report the gray bus was drawn back at its last report, over a kilometer behind where it
// had been driving. It stands where it rolled to a stop.
test('a bus whose GPS goes quiet turns gray where it stopped, never back at its last report, still facing the way it drove', async ({ page }) => {
  const bus = { meters: 500, at: NOW - 5_000 };
  const screen = await follow(page, 'en', { moving: () => bus }), pin = screen.locator('canvas.map-bus');
  await expect(pin).toHaveAttribute('data-quiet', 'false');
  for (let i = 0; i < 2; i++) {
    bus.meters += 402.3; bus.at += 30_000;
    const answer = page.waitForResponse('**/v1/live?**');
    await page.clock.fastForward(30_000); await answer;
  }
  await page.clock.fastForward(5_000);
  const turn = await pin.getAttribute('data-turn');
  const map = screen.locator('.route-map'), place = async () => (await map.getAttribute('data-bus-at'))!.split(',').map(Number) as [number, number];
  const metersOn = (a: [number, number], b: [number, number]) => Math.hypot((b[0] - a[0]) * 111_320, (b[1] - a[1]) * 84_200);
  const start = await place();
  for (let i = 0; i < 5; i++) await page.clock.fastForward(20_000);
  // 110 seconds after its report it is still live and nearly at rest, well down the road.
  await expect(pin).toHaveAttribute('data-quiet', 'false');
  const slowing = await place();
  expect(metersOn(start, slowing), 'drove on').toBeGreaterThan(500);
  await page.clock.fastForward(20_000);
  await expect(pin).toHaveAttribute('data-quiet', 'true');
  await expect(pin).toHaveAttribute('data-turn', turn!);
  expect(metersOn(slowing, await place()), 'jumped back').toBeLessThan(40);
  // Still there on the next look at it.
  await page.clock.fastForward(30_000);
  expect(metersOn(slowing, await place()), 'jumped back later').toBeLessThan(40);
  await expect(screen.getByText(/^Bus \(not live\)\. Last GPS report · /)).toBeVisible();
});
