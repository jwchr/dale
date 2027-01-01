import { expect, test, type Page } from '@playwright/test';
import { liveMapStrings } from '../../src/ui/liveMapStrings';
import { mapStrings } from '../../src/ui/mapStrings';
import { standInEarth } from './earthStandIn';

// Google's 3D scene (D138) on a made-up piece of ground. Nothing here asks Google.
test.use({ serviceWorkers: 'block' });
// The middle of the screen when the map opens. A driving bus needs a street of the map right under it: this one is close enough for the same tap.
const MIDDLE = [40.917, -74.0829] as const, STREET = [40.92, -74.085] as const, NOW = '2026-12-22T18:59';

async function openMap(page: Page, { member = true, answer = {} as { root?: number; tile?: number; streetsAfter?: number }, driving = false } = {}) {
  test.setTimeout(90_000); // GitHub's computers draw without a graphics chip
  const [LAT, LON] = driving ? STREET : MIDDLE;
  await page.route('**/*', route => new URL(route.request().url()).hostname === 'localhost' ? route.fallback() : route.abort());
  // Only a driving bus needs the running clock: a pinned ?now= holds every estimate still.
  const at = (driving ? Date.now() : Date.parse(`${NOW}:00-05:00`)) - 4000;
  // Dale draws a driving bus 20 seconds past its report, so its report is that far back: it starts in the middle of the made-up ground.
  const bus = { route: '165', at }, back = driving ? 0.002 * 20 / 30 : 0;
  await page.route(url => /^\/v\d\/fleet/.test(url.pathname), route => route.fulfill({ json: { v: 2, receivedAt: bus.at, sources: { bus: { source: 'NJ Transit BUSDV2', sourceAt: bus.at } },
    vehicles: [{ key: 'mock-mid', kind: 'bus', route: bus.route, lat: LAT - back, lon: LON, at: bus.at, ...(driving && { was: [[LAT - back - 0.004, LON, at - 60_000], [LAT - back - 0.002, LON, at - 30_000]] }) }] } }));
  const asked = await standInEarth(page, LAT, LON, -10, answer, member);
  await page.addInitScript(() => localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang: 'en', skin: 'household', tourSeen: true })));
  await page.goto(`/?printed=1${driving ? '' : `&now=${NOW}`}`);
  await page.getByRole('button', { name: 'Map', exact: true }).click();
  await expect(page.locator('.live-map-count')).toContainText('1 bus live');
  const map = page.getByRole('region', { name: 'Live map' }), canvas = map.locator('canvas'), picked = page.locator('.live-map-picked');
  const follow = () => expect(async () => {
    const { width, height } = (await canvas.boundingBox())!;
    await canvas.click({ position: { x: width / 2 + 6, y: height / 2 + 6 } });
    await expect(picked).toHaveText(/^Bus 165 /, { timeout: 1000 });
  }).toPass({ timeout: 20_000 });
  return { asked, map, canvas, picked, follow, bus };
}

test('following a bus signed in opens Google\'s 3D scene once, with its credits in full, and never asks Google itself', async ({ page }) => {
  const { asked, map, canvas, picked, follow } = await openMap(page);
  expect(asked.roots).toBe(0);
  await follow();
  await expect(map).toHaveAttribute('data-earth', 'shown', { timeout: 40_000 });
  await expect(page.locator('.live-map-google')).toHaveText('Google Maps Stand-in Survey; Stand-in Photos');
  await expect(page.locator('.live-map-google')).toBeInViewport({ ratio: 1 });
  // On the street, not lost over the first coarse piece of the globe 17 km under it, which left nothing but sky (Dec 29, 2026).
  const { width, height } = (await canvas.boundingBox())!;
  await expect.poll(async () => page.evaluate(async png => {
    const picture = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob()), paper = new OffscreenCanvas(1, 1).getContext('2d')!;
    paper.drawImage(picture, -8, -picture.height / 2, picture.width, picture.height);
    return [...paper.getImageData(0, 0, 1, 1).data.slice(0, 3)].every(part => Math.abs(part - 188) < 12);
  }, (await page.screenshot({ clip: { x: 0, y: height * 0.35, width: width / 3, height: height * 0.2 } })).toString('base64')), { timeout: 15_000 }).toBe(true);
  // Google's terms: no other map beside its own, and so no other map's credit either.
  await expect(map).toHaveAttribute('data-beside', '0');
  await expect(map.locator('.maplibregl-ctrl-attrib')).toBeHidden();
  await page.getByRole('button', { name: liveMapStrings.en.stop, exact: true }).click();
  await expect(picked).toHaveCount(0);
  // Out at the county again the flat map is back; the next bus uses the same opening.
  await page.getByRole('button', { name: 'Bergen', exact: true }).click();
  await expect(map).not.toHaveAttribute('data-earth', { timeout: 20_000 });
  await expect(page.locator('.live-map-google')).toHaveCount(0);
  await expect(map.locator('.maplibregl-ctrl-attrib')).toBeVisible();
  await follow();
  await expect(map).toHaveAttribute('data-earth', 'shown', { timeout: 40_000 });
  expect(asked.roots).toBe(1); expect(asked.google).toBe(0);
  for (const tile of asked.tiles) expect(tile).toMatch(/\/v1\/earth\/tile\/v1\/3dtiles\/datasets\/Stand\/files\/(Globe|In)\.glb\?session=made-up&pass=made-up-pass$/);
});

test("following a bus never opens Google's scene for a guest", async ({ page }) => {
  const { asked, map, follow } = await openMap(page, { member: false });
  await follow();
  await page.waitForTimeout(3000);
  expect(asked.roots).toBe(0);
  await expect(map).not.toHaveAttribute('data-earth');
});

for (const [why, answer] of [['the day\'s openings are used up', { root: 429 }], ['Google\'s tiles do not come', { tile: 502 }]] as const)
  test(`when ${why}, the bus is still followed over the flat map`, async ({ page }) => {
    const { asked, map, picked, follow } = await openMap(page, { answer });
    await follow();
    await expect.poll(() => asked.roots).toBe(1);
    // A scene whose ground never comes gives up after 25 seconds.
    if (answer.tile) await expect(map).toHaveAttribute('data-earth-closed', '', { timeout: 45_000 }); else await page.waitForTimeout(3000);
    await expect(map).not.toHaveAttribute('data-earth');
    await expect(page.locator('.live-map-google')).toHaveCount(0);
    await expect(picked).toHaveText(/^Bus 165 /);
  });

test('a driving bus keeps its street under Google\'s scene', async ({ page }) => {
  const { map, follow } = await openMap(page, { driving: true });
  await follow();
  await expect(map).toHaveAttribute('data-earth', 'shown', { timeout: 40_000 });
  // The streets are read again every second from the map's own tiles, which it drops when nothing uses them: wait for that, then ask for a new reading.
  await expect(map).toHaveAttribute('data-beside', '0');
  await page.waitForTimeout(2000);
  await map.evaluate((element: HTMLElement) => { delete element.dataset.streets; });
  await expect(map).toHaveAttribute('data-streets', /^[1-9]/, { timeout: 10_000 });
  await expect(map).toHaveAttribute('data-earth', 'shown');
});

test('zooming out from a followed bus brings the flat map back', async ({ page }) => {
  const { asked, map, follow } = await openMap(page);
  await follow();
  await expect(map).toHaveAttribute('data-earth', 'shown', { timeout: 40_000 });
  await expect(async () => {
    await page.getByRole('button', { name: 'Zoom out' }).click();
    await expect(map).not.toHaveAttribute('data-earth', { timeout: 700 });
  }).toPass({ timeout: 30_000 });
  await expect(page.locator('.live-map-google')).toHaveCount(0);
  await expect(map).not.toHaveAttribute('data-beside', '0');
  expect(asked.roots).toBe(1);
});

test('moving the map away before Google\'s streets have come still opens them', async ({ page }) => {
  const { asked, map, canvas, picked, follow } = await openMap(page, { answer: { streetsAfter: 6000 } });
  await follow();
  await expect.poll(() => asked.tiles.some(tile => tile.includes('/In.glb')), { timeout: 20_000 }).toBe(true);
  const { x, y, width, height } = (await canvas.boundingBox())!;
  await page.mouse.move(x + width / 2, y + height * 0.4);
  await page.mouse.down(); await page.mouse.move(x + width / 2, y + height * 0.4 + 40, { steps: 4 }); await page.mouse.up();
  await expect(picked).toHaveCount(0);
  await expect(map).not.toHaveAttribute('data-earth');
  await expect(map).toHaveAttribute('data-earth', 'shown', { timeout: 15_000 });
});

test('where Google has nothing to show, a still map goes back to the flat one', async ({ page }) => {
  const { map, canvas, follow } = await openMap(page);
  await follow();
  await expect(map).toHaveAttribute('data-earth', 'shown', { timeout: 40_000 });
  await page.getByRole('button', { name: liveMapStrings.en.stop, exact: true }).click();
  // Off the stand-in's 500 m of ground, and then nothing moves any more.
  const { x, y, width, height } = (await canvas.boundingBox())!;
  for (let i = 0; i < 4; i++) {
    await page.mouse.move(x + width / 2, y + height * 0.35);
    await page.mouse.down(); await page.mouse.move(x + width / 2, y + height * 0.7, { steps: 5 }); await page.mouse.up();
  }
  await expect(map).not.toHaveAttribute('data-earth', { timeout: 20_000 });
  await expect(page.locator('.live-map-google')).toHaveCount(0);
});

for (const back of [true, false])
  test(`when the phone takes its graphics ${back ? 'away and gives them back' : 'away for good'}, the flat map returns without Google's credits`, async ({ page }) => {
    const { map, canvas, follow } = await openMap(page);
    await follow();
    await expect(map).toHaveAttribute('data-earth', 'shown', { timeout: 40_000 });
    await canvas.evaluate(async (element: HTMLCanvasElement, back) => {
      const gl = element.getContext('webgl2')!.getExtension('WEBGL_lose_context')!;
      gl.loseContext();
      if (back) { await new Promise(done => setTimeout(done, 800)); gl.restoreContext(); }
    }, back);
    if (!back) await page.getByRole('button', { name: mapStrings.en.retry }).click({ timeout: 15_000 });
    await expect(map).not.toHaveAttribute('data-earth', { timeout: 20_000 });
    await expect(map).not.toHaveAttribute('data-beside', '0');
    await expect(page.locator('.live-map-google')).toHaveCount(0);
    await expect(map).not.toHaveClass(/live-map-earth/);
  });

test('the followed bus has a gold-framed sign in Google\'s scene, and a new one when it starts on another route', async ({ page }) => {
  const { map, canvas, picked, follow, bus } = await openMap(page);
  await follow();
  await expect(map).toHaveAttribute('data-earth', 'shown', { timeout: 40_000 });
  const { x, y, width, height } = (await canvas.boundingBox())!, clip = { x: x + width / 2 - 100, y: y + height / 2 - 220, width: 200, height: 280 };
  /** How many pixels over the bus wear this color. */
  const wearing = async (color: number[]) =>
    page.evaluate(async ({ png, color }) => {
      const picture = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob()), paper = new OffscreenCanvas(picture.width, picture.height).getContext('2d')!;
      paper.drawImage(picture, 0, 0);
      const { data } = paper.getImageData(0, 0, picture.width, picture.height);
      let count = 0;
      for (let i = 0; i < data.length; i += 4) if ([0, 1, 2].every(k => Math.abs(data[i + k]! - color[k]!) < 12)) count++;
      return count;
    }, { png: (await page.screenshot({ clip })).toString('base64'), color });
  /** The color of its route, taken from the panel's own badge. */
  const inRouteColor = async () => wearing(await page.locator('.live-map-badge').evaluate(badge => getComputedStyle(badge).backgroundColor.match(/\d+/g)!.map(Number)));
  const gold = () => wearing([255, 201, 40]);
  await expect.poll(inRouteColor, { timeout: 20_000 }).toBeGreaterThan(300);
  expect(await gold()).toBeGreaterThan(100);
  await expect(page.locator('.live-map-count')).toHaveText(liveMapStrings.en.estimate);
  bus.route = '190'; bus.at += 2000;
  await expect(picked).toHaveText(/^Bus 190 /, { timeout: 40_000 });
  await expect.poll(inRouteColor, { timeout: 10_000 }).toBeGreaterThan(300);
  expect(await gold()).toBeGreaterThan(100);
  // Let go, it is one of the others again, and the whole count is back.
  await page.getByRole('button', { name: liveMapStrings.en.stop, exact: true }).click();
  await expect(page.locator('.live-map-count')).toContainText('1 bus live');
  await expect.poll(gold, { timeout: 10_000 }).toBe(0);
});

test('after a failed opening, the next tap on a bus asks again', async ({ page }) => {
  const answer: { root?: number } = { root: 503 }, { asked, map, canvas, follow } = await openMap(page, { answer });
  await follow();
  await expect.poll(() => asked.roots).toBe(1);
  delete answer.root;
  // A tap while the camera is still dropping in stops it on the way, with the bus off the middle; it takes 1.4 seconds.
  await page.waitForTimeout(2000);
  await expect(async () => {
    const { width, height } = (await canvas.boundingBox())!;
    await canvas.click({ position: { x: width / 2 - 20, y: height / 2 + 10 } });
    await expect.poll(() => asked.roots, { timeout: 1500 }).toBe(2);
  }).toPass({ timeout: 20_000 });
  await expect(map).toHaveAttribute('data-earth', 'shown', { timeout: 40_000 });
});
