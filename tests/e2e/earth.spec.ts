import { expect, test, type Page } from '@playwright/test';
import { liveMapStrings } from '../../src/ui/liveMapStrings';
import { standInEarth } from './earthStandIn';

// Google's 3D scene (D138) on a made-up piece of ground. Nothing here asks Google.
test.use({ serviceWorkers: 'block' });
const LAT = 40.89, LON = -74.05;

async function openMap(page: Page, { address = '/?printed=1&earth=1', member = true, answer = {} as { root?: number; tile?: number } } = {}) {
  test.setTimeout(90_000); // GitHub's computers draw without a graphics chip
  await page.route('**/*', route => new URL(route.request().url()).hostname === 'localhost' ? route.fallback() : route.abort());
  const at = Date.now() - 4000;
  await page.route(url => /^\/v\d\/fleet/.test(url.pathname), route => route.fulfill({ json: { v: 2, receivedAt: at, sources: { bus: { source: 'NJ Transit BUSDV2', sourceAt: at } },
    vehicles: [{ key: 'mock-mid', kind: 'bus', route: '165', lat: LAT, lon: LON, at }] } }));
  const asked = await standInEarth(page, LAT, LON, -10, answer);
  await page.addInitScript(member => {
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang: 'en', skin: 'household', tourSeen: true }));
    if (!member) localStorage.removeItem('dale.charge.key.v1');
  }, member);
  await page.goto(address);
  await page.getByRole('button', { name: 'Map', exact: true }).click();
  await expect(page.locator('.live-map-count')).toContainText('1 bus live');
  const map = page.getByRole('region', { name: 'Live map' }), canvas = map.locator('canvas'), picked = page.locator('.live-map-picked');
  const follow = () => expect(async () => {
    const { width, height } = (await canvas.boundingBox())!;
    await canvas.click({ position: { x: width / 2 + 6, y: height / 2 + 6 } });
    await expect(picked).toHaveText(/^Bus 165 /, { timeout: 1000 });
  }).toPass({ timeout: 20_000 });
  return { asked, map, canvas, picked, follow };
}

test('following a bus signed in opens Google\'s 3D scene once, with its credits in full, and never asks Google itself', async ({ page }) => {
  const { asked, map, picked, follow } = await openMap(page);
  expect(asked.roots).toBe(0);
  await follow();
  await expect(map).toHaveAttribute('data-earth', 'shown', { timeout: 40_000 });
  await expect(page.locator('.live-map-google')).toHaveText('Google Maps Stand-in Survey; Stand-in Photos');
  await expect(page.locator('.live-map-google')).toBeInViewport({ ratio: 1 });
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
  for (const tile of asked.tiles) expect(tile).toMatch(/\/v1\/earth\/tile\/v1\/3dtiles\/datasets\/Stand\/files\/In\.glb\?session=made-up&pass=made-up-pass$/);
});

for (const [who, set] of [['a guest', { member: false }], ['anyone while it is on trial', { address: '/?printed=1' }]] as const)
  test(`following a bus never opens Google's scene for ${who}`, async ({ page }) => {
    const { asked, map, follow } = await openMap(page, set);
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
    await page.waitForTimeout(3000);
    await expect(map).not.toHaveAttribute('data-earth');
    await expect(page.locator('.live-map-google')).toHaveCount(0);
    await expect(picked).toHaveText(/^Bus 165 /);
  });
