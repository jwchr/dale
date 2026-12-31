import { expect, test, type Page } from '@playwright/test';
import { FLEET2_PATH, FLEET3_PATH, FLEET_PATH, FLEET_START_PATH, FLEET_TRAIN_SOURCE, type FleetPacket, type FleetPacket2 } from '../../src/domain/fleet';
import { strings, type Lang } from '../../src/ui/i18n';
import { liveMapStrings } from '../../src/ui/liveMapStrings';

/** The middle of the screen when the map opens, on the whole of Bergen County (the Pixel 7 these tests use). */
const MIDDLE = { lat: 40.917, lon: -74.0829 };
const AT = Date.parse('2026-12-22T23:58:00Z');
const fleet: FleetPacket = {
  v: 1, source: 'NJ Transit BUSDV2', receivedAt: AT, sourceAt: AT,
  vehicles: [
    { key: 'mock-a', kind: 'bus', route: '165', lat: 40.93, lon: -74.03, at: AT },
    { key: 'mock-b', kind: 'bus', route: '163', lat: 40.88, lon: -74.14, at: AT },
    { key: 'mock-c', kind: 'lightrail', route: 'HBLR', lat: 40.79, lon: -74.01, at: AT },
  ],
};
const copy = {
  en: { open: 'Map', title: 'Live map', nj: 'All NJ', count: /2 buses and 1 light rail car live · NJ Transit · newest\s6:58\sPM\. Movement between reports is estimated\./ },
  es: { open: 'Mapa', title: 'Mapa en vivo', nj: 'Todo NJ', count: /2 autobuses y 1 vagón de tren ligero en vivo · NJ Transit · más reciente\s6:58\s*p\.\s*m\. El movimiento entre reportes es una estimación\./ },
};

test.use({ serviceWorkers: 'block' });

async function openMap(page: Page, lang: Lang, status: number, packet = fleet, v2?: FleetPacket2, start?: FleetPacket2) {
  await page.addInitScript(lang => {
    // The Live map row sits on the saved trip's Dashboard card (D117).
    localStorage.setItem('arriba.favorites.v1', JSON.stringify([{ id: 'map', label: 'Home', fromStopId: 'PABT', toStopId: 'W10', routeIds: ['R165', 'R165T'] }]));
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang, skin: 'household', tourSeen: true }));
  }, lang);
  await page.route('**/*', route => new URL(route.request().url()).hostname === 'localhost' ? route.fallback() : route.abort());
  let requests = 0;
  // The newest list is missing unless a check supplies it, as on a Worker from before D118.
  await page.route(url => url.pathname === FLEET3_PATH || url.pathname === FLEET_START_PATH, route => {
    requests++;
    return start && new URL(route.request().url()).pathname === FLEET_START_PATH ? route.fulfill({ json: start }) : route.fulfill({ status: 404 });
  });
  await page.route(url => url.pathname === FLEET2_PATH, route => {
    requests++;
    return v2 ? route.fulfill({ json: v2 }) : route.fulfill({ status: 404 });
  });
  await page.route(url => url.pathname === FLEET_PATH, route => {
    requests++;
    return status === 200 ? route.fulfill({ json: packet }) : route.fulfill({ status });
  });
  await page.goto('/?printed=1&now=2026-12-22T18:59');
  const entry = page.getByRole('button', { name: copy[lang].open, exact: true });
  await expect(entry).toBeVisible();
  expect(requests).toBe(0);
  await entry.click();
  await expect(page.getByRole('heading', { name: copy[lang].title, exact: true })).toBeVisible();
  return entry;
}

for (const lang of ['en', 'es'] as const) test(`opens from the Dashboard and shows buses after v2 returns 404 in ${lang}`, async ({ page }) => {
  const v1 = page.waitForResponse(response => new URL(response.url()).pathname === FLEET_PATH && response.ok());
  const entry = await openMap(page, lang, 200);
  await v1;
  await expect(page.locator('.live-map').getByRole('status')).toHaveText(copy[lang].count);
  await expect(page.getByRole('region', { name: copy[lang].title }).locator('canvas')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Bergen', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const all = page.getByRole('button', { name: copy[lang].nj, exact: true });
  await all.click();
  await expect(all).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: strings[lang].back, exact: true }).click();
  await expect(entry).toBeVisible();
  await expect(page.getByRole('button', { name: strings[lang].dash.tabs.dashboard, exact: true })).toHaveAttribute('aria-current', 'page');
});

for (const lang of ['en', 'es'] as const) test(`counts and follows a commuter train in ${lang}`, async ({ page }) => {
  const legacyRequests: string[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname === FLEET_PATH) legacyRequests.push(request.url()); });
  const v2: FleetPacket2 = { v: 2, receivedAt: AT, sources: {
    bus: { source: fleet.source, sourceAt: AT }, train: { source: FLEET_TRAIN_SOURCE, sourceAt: AT },
  }, vehicles: [fleet.vehicles[0]!, { key: 'mock-train', kind: 'train', route: 'PASC', ...MIDDLE, at: AT - 40_000, load: 'few' }] };
  await openMap(page, lang, 404, fleet, v2);
  await expect(page.locator('.live-map-count')).toHaveText(lang === 'en'
    ? /^1 bus and 1 train live · NJ Transit · newest/ : /^1 autobús y 1 tren en vivo · NJ Transit · más reciente/);
  const canvas = page.getByRole('region', { name: copy[lang].title }).locator('canvas');
  const picked = page.locator('.live-map-picked');
  await expect(async () => {
    await canvas.click({ position: { x: (await canvas.boundingBox())!.width / 2 + 6, y: (await canvas.boundingBox())!.height / 2 + 6 } });
    await expect(picked).toHaveText(lang === 'en'
      ? 'Train · Pascack Valley Line ID MOCK- · NJ Transit update 100 seconds ago'
      : 'Tren · Pascack Valley Line ID MOCK- · actualización de NJ Transit hace 100 segundos', { timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await expect(page.locator('.live-map-load')).toHaveText(lang === 'en' ? 'Few seats left' : 'Quedan pocos asientos');
  await page.screenshot({ path: `test-results/map-train-load-${lang}.png` });
  const badge = page.locator('.live-map-badge');
  await expect(badge).toHaveText('PASC');
  await expect(badge).toHaveCSS('background-color', 'rgb(148, 33, 154)');
  expect(legacyRequests).toEqual([]);
});

test('shows no live vehicles on a 404 and a usable message without WebGL', async ({ page }) => {
  await page.addInitScript(() => {
    const context = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...options: unknown[]) {
      return type.startsWith('webgl') || type === 'experimental-webgl' ? null : Reflect.apply(context, this, [type, ...options]);
    } as typeof context;
  });
  const entry = await openMap(page, 'en', 404);
  await expect(page.locator('.live-map').getByRole('status')).toHaveText('No live vehicles right now.');
  await expect(page.locator('.live-map').getByRole('note')).toContainText("The map can't load right now");
  await expect(page.getByRole('button', { name: 'Try the map again', exact: true })).toBeVisible();
  await page.getByRole('button', { name: strings.en.back, exact: true }).click();
  await expect(entry).toBeVisible();
});

test('asks the newer list again after both lists were missing, as while the Worker is still starting', async ({ page }) => {
  await openMap(page, 'en', 404);
  await expect(page.locator('.live-map').getByRole('status')).toHaveText('No live vehicles right now.');
  const v2: FleetPacket2 = { v: 2, receivedAt: AT, sources: { train: { source: FLEET_TRAIN_SOURCE, sourceAt: AT } },
    vehicles: [{ key: 'mock-train', kind: 'train', route: 'PASC', ...MIDDLE, at: AT - 40_000 }] };
  await page.route(url => url.pathname === FLEET2_PATH, route => route.fulfill({ json: v2 }));
  // Coming back to the tab asks again at once.
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.locator('.live-map-count')).toHaveText(/^1 train live · NJ Transit · newest/);
});

test('a map showing the older list picks up trains once the newer list answers, as after a Worker update', async ({ page }) => {
  await openMap(page, 'en', 200);
  await expect(page.locator('.live-map-count')).toHaveText(/ live · NJ Transit · newest/);
  await expect(page.locator('.live-map-count')).not.toHaveText(/train/);
  const v2: FleetPacket2 = { v: 2, receivedAt: AT, sources: { train: { source: FLEET_TRAIN_SOURCE, sourceAt: AT } },
    vehicles: [{ key: 'mock-train', kind: 'train', route: 'PASC', ...MIDDLE, at: AT - 40_000 }] };
  await page.route(url => url.pathname === FLEET2_PATH, route => route.fulfill({ json: v2 }));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.locator('.live-map-count')).toHaveText(/^1 train live · NJ Transit · newest/);
});

test('shows a train whose report is four minutes old once the newest list answers (D118)', async ({ page }) => {
  await openMap(page, 'en', 200);
  await expect(page.locator('.live-map-count')).not.toHaveText(/train/);
  const v3: FleetPacket2 = { v: 2, receivedAt: AT, sources: { train: { source: FLEET_TRAIN_SOURCE, sourceAt: AT } },
    vehicles: [{ key: 'mock-train', kind: 'train', route: 'PASC', ...MIDDLE, at: AT - 240_000 }] };
  await page.route(url => url.pathname === FLEET_START_PATH, route => route.fulfill({ json: v3 }));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.locator('.live-map-count')).toHaveText(/^1 train live · NJ Transit · newest/);
});

// Each check opens the map fresh and taps once: after a tap the camera swings in behind the bus, so the dot is no
// longer at the middle of the canvas for a second tap.
async function followMiddleBus(page: Page, start?: FleetPacket2) {
  // The map opens centered on this point, so the dot sits at the middle of the canvas.
  const one: FleetPacket = { ...fleet, vehicles: [{ key: 'mock-mid', kind: 'bus', route: '165', ...MIDDLE, at: AT }] };
  await openMap(page, 'en', 200, one, undefined, start);
  const canvas = page.getByRole('region', { name: 'Live map' }).locator('canvas');
  const picked = page.locator('.live-map-picked');
  await expect(picked).toHaveCount(0);
  await expect(async () => {
    await canvas.click({ position: { x: (await canvas.boundingBox())!.width / 2 + 6, y: (await canvas.boundingBox())!.height / 2 + 6 } });
    await expect(picked).toHaveText(/^Bus 165 ID MOCK- · NJ Transit update \d+ seconds ago$/, { timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  return { canvas, picked };
}

test('tapping a bus shows its route, the source and how old NJ Transit\'s update is; tapping empty map lets it go', async ({ page }) => {
  const { canvas, picked } = await followMiddleBus(page);
  await expect(page.locator('.live-map-speed')).toHaveText(liveMapStrings.en.unmeasured);
  // The follow panel covers the bottom of the map, so the empty spot to tap is near the top.
  await canvas.click({ position: { x: 12, y: 60 } });
  await expect(picked).toHaveCount(0);
});

test('"Stop following" lets the bus go and the panel leaves with it', async ({ page }) => {
  const { picked } = await followMiddleBus(page);
  await page.getByRole('button', { name: liveMapStrings.en.stop, exact: true }).click();
  await expect(picked).toHaveCount(0);
});

test('a followed bus that drops out of NJ Transit\'s list is named "not reporting", with "Stop following" still there', async ({ page }) => {
  // The list is asked for every 15 seconds, so the replacement can take two rounds to arrive.
  test.setTimeout(90_000);
  const { picked } = await followMiddleBus(page);
  const other: FleetPacket = { ...fleet, vehicles: [{ key: 'mock-other', kind: 'bus', route: '163', lat: 40.88, lon: -74.14, at: AT }] };
  await page.route(url => url.pathname === FLEET_PATH, route => route.fulfill({ json: other }));
  await expect(picked).toHaveText('Bus 165 · not reporting ID MOCK-', { timeout: 60_000 });
  // Its ID stays, so a rider can still say which bus it was (Jeff, Dec 29, 2026).
  await page.getByRole('button', { name: liveMapStrings.en.stop, exact: true }).click();
  await expect(picked).toHaveCount(0);
});

test('a bus is already driving when the map opens, and only opening or waking asks for its earlier places (Jeff, Dec 29, 2026)', async ({ page }) => {
  test.setTimeout(60_000);
  const start: FleetPacket2 = { v: 2, receivedAt: AT, sources: { bus: { source: 'NJ Transit BUSDV2', sourceAt: AT } },
    vehicles: [{ key: 'mock-mid', kind: 'bus', route: '165', ...MIDDLE, at: AT, was: [[MIDDLE.lat - 0.004, MIDDLE.lon, AT - 60_000], [MIDDLE.lat - 0.002, MIDDLE.lon, AT - 30_000]] }] };
  const asked: string[] = [];
  page.on('request', request => { const { pathname } = new URL(request.url()); if (/^\/v\d\/fleet/.test(pathname)) asked.push(pathname); });
  await followMiddleBus(page, start);
  // 445 meters in a minute.
  await expect(page.locator('.live-map-speed')).toHaveText(liveMapStrings.en.moving(17));
  await expect.poll(() => asked.includes(FLEET3_PATH), { timeout: 30_000 }).toBe(true);
  expect(asked.filter(path => path === FLEET_START_PATH)).toHaveLength(1);
  expect(asked[0]).toBe(FLEET_START_PATH);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect.poll(() => asked.filter(path => path === FLEET_START_PATH).length).toBe(2);
});

test('asks for every route\'s streets once, when the map opens, and works without them', async ({ page }) => {
  const asked: string[] = [];
  page.on('request', request => { if (request.url().includes('/data/bus-lines.json')) asked.push(request.url()); });
  await page.goto('/?printed=1&now=2026-12-22T18:59');
  await expect(page.getByRole('button', { name: 'Map', exact: true })).toBeVisible();
  expect(asked).toEqual([]);
  await openMap(page, 'en', 200);
  await expect.poll(() => asked.length).toBe(1);
  await expect(page.locator('.live-map').getByRole('status')).toHaveText(copy.en.count);
});

// Jeff, Dec 29, 2026: "The buses still don't move when I look". A phone set to less motion used to get a still map (D139).
test('buses keep driving on a phone set to less motion', async ({ page }) => {
  // GitHub's computers draw the full-screen map without a graphics chip: one picture can take several seconds there.
  test.setTimeout(90_000);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang: 'en', skin: 'household', tourSeen: true })));
  await page.route('**/*', route => new URL(route.request().url()).hostname === 'localhost' ? route.fallback() : route.abort());
  // The one check here on the running clock: a pinned ?now= holds every estimate still.
  const at = Date.now() - 5_000;
  const start: FleetPacket2 = { v: 2, receivedAt: at, sources: { bus: { source: 'NJ Transit BUSDV2', sourceAt: at } },
    vehicles: [{ key: 'mock-mid', kind: 'bus', route: '165', ...MIDDLE, at, was: [[MIDDLE.lat - 0.008, MIDDLE.lon, at - 60_000], [MIDDLE.lat - 0.004, MIDDLE.lon, at - 30_000]] }] };
  await page.route(url => /^\/v\d\/fleet/.test(url.pathname), route => route.fulfill({ json: start }));
  await page.goto('/?printed=1');
  await page.getByRole('button', { name: 'Map', exact: true }).click();
  const canvas = page.getByRole('region', { name: 'Live map' }).locator('canvas');
  await expect(page.locator('.live-map-count')).toContainText('1 bus live');
  await page.getByRole('button', { name: 'Zoom in' }).click({ clickCount: 3, delay: 50 });
  // The map itself has settled once two pictures without the bus's own patch agree; then only the bus can change the picture.
  const box = (await canvas.boundingBox())!, mid = { x: box.x + box.width / 2 - 90, y: box.y + box.height / 2 - 110, width: 180, height: 130 };
  const corner = { x: box.x + 10, y: box.y + box.height - 170, width: 120, height: 60 };
  await expect(async () => {
    const one = await page.screenshot({ clip: corner }); await page.waitForTimeout(700);
    expect(one.equals(await page.screenshot({ clip: corner }))).toBe(true);
  }).toPass({ timeout: 20_000 });
  // A late tile could change one picture. Only a driving bus changes every one of them.
  let last = await page.screenshot({ clip: mid });
  for (let i = 0; i < 4; i++) {
    await page.waitForTimeout(900);
    const next = await page.screenshot({ clip: mid });
    expect(next.equals(last), `picture ${i + 1} is the same as the one before`).toBe(false); last = next;
  }
});

const EMPTY_PHOTO = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
// A real photo is thousands of bytes; the state's empty picture is 872.
const PHOTO = Buffer.concat([EMPTY_PHOTO, Buffer.alloc(3000)]);

test('up close the map shows the state\'s air photos with their credit, and asks for none before that (D138)', async ({ page }) => {
  test.setTimeout(90_000); // about 25 seconds on GitHub's computers, which draw without a graphics chip
  const asked: string[] = [];
  page.on('request', request => { if (new URL(request.url()).hostname === 'maps.nj.gov') asked.push(request.url()); });
  await openMap(page, 'en', 200);
  let photo = PHOTO;
  await page.route('https://maps.nj.gov/**', route => route.fulfill({ body: photo, contentType: 'image/png', headers: { 'access-control-allow-origin': '*' } }));
  await expect(page.locator('.live-map-count')).toHaveText(copy.en.count);
  await page.waitForTimeout(1500);
  expect(asked).toEqual([]);
  const map = page.getByRole('region', { name: 'Live map' });
  for (let i = 0; i < 6; i++) await page.getByRole('button', { name: 'Zoom in' }).click();
  await expect(map).toHaveAttribute('data-photo', 'shown', { timeout: 20_000 });
  await expect(map.locator('.maplibregl-ctrl-attrib-inner')).toContainText('Photos: NJ Office of GIS, 2020', { timeout: 15_000 });
  expect(asked[0]).toMatch(/\/Orthos_Natural_2020_NJ_WM\/MapServer\/tile\/\d+\/\d+\/\d+$/);
  // Past the state line the photos are empty: the drawn buildings come back.
  photo = EMPTY_PHOTO;
  const { x, y, width, height } = (await page.locator('.live-map canvas.maplibregl-canvas').boundingBox())!;
  await expect(async () => {
    await page.mouse.move(x + width - 80, y + height / 3); await page.mouse.down();
    await page.mouse.move(x + 20, y + height / 3, { steps: 5 }); await page.mouse.up();
    await expect(map).not.toHaveAttribute('data-photo', { timeout: 1500 });
  }).toPass({ timeout: 30_000 });
});

test('with the state\'s photos down the drawn map stays, and tapping the sign above a bus follows it', async ({ page }) => {
  const { canvas, picked } = await followMiddleBus(page);
  const map = page.getByRole('region', { name: 'Live map' });
  await page.waitForTimeout(2000); // the camera flies in to the bus
  await page.getByRole('button', { name: liveMapStrings.en.stop, exact: true }).click();
  await expect(picked).toHaveCount(0);
  // The camera backs away with the bus still in the middle: its sign floats above it, out of a fingertip's reach of the bus itself.
  await page.waitForTimeout(1500);
  const { width, height } = (await canvas.boundingBox())!;
  await expect(async () => {
    await canvas.click({ position: { x: width / 2, y: height / 2 - 42 } });
    await expect(picked).toHaveText(/^Bus 165 /, { timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await expect(map).not.toHaveAttribute('data-photo');
  await expect(page.locator('.map-failed')).toHaveCount(0);
});

// Jeff, Dec 30, 2026: "add a line showing the border of New Jersey ... dim the other states ... just Bergen County and outline it".
test('New Jersey stands out from the states around it, and the area picked is outlined', async ({ page }) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await openMap(page, 'en', 200, { ...fleet, vehicles: [{ ...fleet.vehicles[0]!, lat: 39.4, lon: -74.6 }] });
  /** The middle color of a patch, and how much of it is the outline's blue. */
  const look = async (x: number, y: number, width: number, height: number) => page.evaluate(async png => {
    const image = await createImageBitmap(await (await fetch('data:image/png;base64,' + png)).blob()), c = new OffscreenCanvas(image.width, image.height).getContext('2d')!;
    c.drawImage(image, 0, 0);
    const { data } = c.getImageData(0, 0, image.width, image.height), light: number[] = [];
    let blue = 0;
    for (let i = 0; i < data.length; i += 4) { light.push(data[i]! + data[i + 1]! + data[i + 2]!); if (data[i]! < 20 && Math.abs(data[i + 1]! - 87) < 12 && Math.abs(data[i + 2]! - 168) < 12) blue++; }
    return { light: light.sort((a, b) => a - b)[light.length >> 1]! / 3, blue };
  }, (await page.screenshot({ clip: { x, y, width, height } })).toString('base64'));
  // New York State above, Bergen County in the middle.
  await expect(async () => {
    const newYork = await look(20, 90, 340, 90), bergen = await look(150, 330, 100, 40);
    expect(bergen.light - newYork.light).toBeGreaterThan(40);
    expect((await look(90, 240, 270, 130)).blue).toBeGreaterThan(200);
  }).toPass({ timeout: 25_000 });
  await page.getByRole('button', { name: 'North Jersey', exact: true }).click();
  await expect(async () => expect((await look(10, 280, 150, 240)).blue).toBeGreaterThan(200)).toPass({ timeout: 15_000 });
  // Held sideways the zoom buttons sit beside the area buttons, whose row must not take their taps.
  await page.setViewportSize({ width: 667, height: 375 });
  for (const name of ['Zoom in', 'Zoom out']) await page.getByRole('button', { name, exact: true }).click({ timeout: 5000 });
});

test('the live map fills the screen with the wordmark in its top left corner, and Back leaves it (D140)', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openMap(page, 'en', 200);
  const box = (await page.getByRole('region', { name: 'Live map' }).boundingBox())!;
  expect([box.x, box.y, box.width, box.height]).toEqual([0, 0, 390, 844]);
  const mark = page.getByRole('img', { name: 'Dale!', exact: true }), back = page.getByRole('button', { name: strings.en.back, exact: true });
  const at = (await mark.boundingBox())!;
  expect(at.x).toBeLessThan(30); expect(at.y).toBeLessThan(30);
  await expect(page.getByRole('navigation')).toHaveCount(0);
  await expect(page.locator('.beta-pill')).toBeInViewport({ ratio: 1 });
  // Enlarged text: nothing leaves the screen and nothing covers the buttons.
  for (const size of ['100%', '200%']) {
    await page.addStyleTag({ content: `html { font-size: ${size} !important; }` });
    for (const button of [back, page.getByRole('button', { name: 'All NJ' }), page.getByRole('button', { name: 'Zoom in' }), page.getByRole('button', { name: 'Zoom out' })]) {
      await expect(button).toBeInViewport({ ratio: 1 }); await button.click({ trial: true });
    }
    expect(await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.scrollHeight])).toEqual([390, 844]);
  }
  await back.click();
  await expect(page.getByRole('button', { name: 'Map', exact: true })).toBeVisible();
  await expect(page.locator('.tab-bar')).toBeVisible();
});
