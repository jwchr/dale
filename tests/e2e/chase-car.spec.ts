import { expect, test, type Page } from '@playwright/test';
import { demoDataset } from '../../src/data/demo';
import { LIVE_SOURCE } from '../../src/domain/liveBus';
import { chasePhone, chaseRoadStops } from '../fixtures/chaseRoads';

const API = 'https://dale-live.test.workers.dev';
const NOW = Date.parse('2026-11-04T07:20:00-05:00');
const TRIP = 'L0-WKDY-420@20261104';
const roadRequest = /\/data\/roads\.dat\?v=\d+-\d+$/;
test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });

async function follow(page: Page, lang: 'en' | 'es', accuracy = 12, denied = false) {
  const dataset = structuredClone(demoDataset);
  dataset.meta = { ...dataset.meta, demo: false, realtime: { provider: 'njt-bus-g2' } };
  dataset.stops = dataset.stops.map(stop => ({ ...stop, ...chaseRoadStops[stop.id as keyof typeof chaseRoadStops] }));
  const cors = { 'access-control-allow-origin': '*' };
  await page.clock.install({ time: NOW });
  await page.addInitScript(({ lang, accuracy, denied, point }) => {
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang, skin: 'household', theme: 'light' }));
    localStorage.setItem('arriba.favorites.v1.g2', JSON.stringify([{
      id: 'synthetic-commute', label: 'Test commute', fromStopId: 'D1', toStopId: 'PABT', routeIds: ['R165'],
    }]));
    const state = { watches: 0, stops: 0, update: undefined as ((lat: number, lon: number) => void) | undefined,
      sent: [] as ShareData[], shareError: '' };
    Reflect.set(window, 'chaseTest', state);
    Object.defineProperty(navigator, 'geolocation', { value: {
      watchPosition(success: PositionCallback, error: PositionErrorCallback) {
        state.watches++;
        state.update = (latitude, longitude) => success({ coords: { latitude, longitude, accuracy }, timestamp: Date.now() } as GeolocationPosition);
        queueMicrotask(() => {
          if (denied) error({ code: 1, PERMISSION_DENIED: 1 } as GeolocationPositionError);
          else state.update?.(point.lat, point.lon);
        });
        return state.watches;
      },
      clearWatch() { state.stops++; state.update = undefined; },
    } });
    Object.defineProperty(navigator, 'share', { value: async (payload: ShareData) => {
      if (state.shareError) throw new DOMException('Mocked share error', state.shareError);
      state.sent.push(payload);
    } });
  }, { lang, accuracy, denied, point: chasePhone });
  await page.route(API + '/**', route => route.fulfill({ status: 503, headers: cors }));
  await page.route(API + '/v1/schedule', route => route.fulfill({ json: dataset, headers: cors }));
  await page.route(API + '/v1/live?**', route => route.fulfill({ headers: cors, json: {
    v: 1, source: LIVE_SOURCE, feedVersion: dataset.meta.feedVersion, tripInstanceId: TRIP, receivedAt: NOW,
    vehicles: { state: 'ok' }, updates: { state: 'ok' }, updatedAt: NOW - 10_000,
    observations: [{ tripInstanceId: TRIP, vehicleId: 'synthetic-bus', observedAt: NOW - 5_000, lat: 40.88, lon: -74.045,
      stopCall: { status: 'stopped_at', stopIndex: 0, stopId: 'D1' } }],
    predictions: [1, 18, 30].map((minutes, i) => ({ stopIndex: i + 1, at: NOW + minutes * 60_000, observedAt: NOW - 10_000, kind: 'departure' })),
    skippedStops: [],
  } }));
  await page.goto('/?live=1');
  await page.locator('.just-left').click();
  await page.getByRole('button', { name: lang === 'es' ? /165 hacia New York.*7:00/ : /165 to New York.*7:00/ }).click();
  const screen = page.locator('.follow-bus');
  await expect(screen.locator('.follow-stop').nth(1)).toContainText(lang === 'es' ? 'Predicción de NJ Transit' : 'NJ Transit prediction');
  return screen;
}

for (const lang of ['en', 'es'] as const) {
  const es = lang === 'es';
  test(`routes on the phone and offers only a public boarding stop (${lang})`, async ({ page, context }) => {
    const traffic: { url: string; body: string }[] = [];
    context.on('request', r => traffic.push({ url: r.url(), body: r.postData() ?? '' }));
    const screen = await follow(page, lang);
    const findMe = screen.getByRole('button', { name: es ? 'Mostrarme y cuándo llega a mí' : 'Show me and how soon it reaches me' });
    expect(await page.evaluate(() => Reflect.get(window, 'chaseTest').watches)).toBe(0);
    await findMe.click();
    await expect(screen.locator('.follow-map-me')).toContainText(es ? 'Parada más cercana' : 'Closest stop ahead');
    expect(traffic.filter(r => /roads\.(dat|worker-)/.test(r.url))).toHaveLength(0);

    const start = screen.getByRole('button', { name: es ? 'Alcanzarlo en auto' : 'Catch it by car', exact: true });
    const fetched = page.waitForResponse(response => roadRequest.test(response.url()) && response.ok());
    await start.click();
    await fetched;
    const card = screen.locator('.chase-card');
    const best = card.locator('.chase-best');
    await expect(card.getByRole('heading')).toHaveText(es ? '¿Dónde puedes alcanzarlo?' : 'Where can you catch it?');
    await expect(best).toContainText('Oak St');
    await expect(best).toContainText(es ? /\d+ min de margen/ : /\d+ min to spare/);
    await expect(card).toContainText(es ? 'Última parada con margen' : 'Last stop with time to spare');
    await expect(card.locator('.chase-missed')).toContainText('Maple Ave');
    await expect(card.locator('.chase-missed')).toContainText(es ? 'El autobús llega antes' : 'Bus gets there first');
    await expect(card.locator('.chase-missed').getByRole('button')).toHaveCount(0);
    await expect(card).toContainText(es ? /Hasta la última posición del autobús: \d+ min en auto/ : /To last bus position: \d+ min drive \(from 7:19/);
    await expect(card).toContainText(es ? '40 pies' : '40 ft');
    await expect(card).toContainText(es ? 'Incluye 3 min' : 'Includes 3 min');
    expect(await page.evaluate(() => Reflect.get(window, 'chaseTest').watches)).toBe(1);

    const toggle = best.getByRole('button', { name: /Oak St/, expanded: false }).or(best.getByRole('button', { name: /Oak St/, expanded: true }));
    expect((await toggle.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await toggle.focus();
    await page.keyboard.press('Enter');
    await expect(toggle).toBeFocused();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const maps = best.getByRole('link', { name: es ? 'Abrir en Google Maps' : 'Open in Google Maps' });
    await expect(maps).toHaveAttribute('target', '_blank');
    await expect(maps).toHaveAttribute('rel', 'noopener noreferrer');
    const href = new URL((await maps.getAttribute('href'))!);
    const destination = `${chaseRoadStops.D3.lat},${chaseRoadStops.D3.lon}`;
    expect(Object.fromEntries(href.searchParams)).toEqual({ api: '1', travelmode: 'driving', destination });

    const share = best.getByRole('button', { name: es ? 'Enviar al auto' : 'Send to car' });
    await share.click();
    const [shared] = await page.evaluate(() => Reflect.get(window, 'chaseTest').sent as ShareData[]);
    if (!es) {
      await page.evaluate(() => { Reflect.get(window, 'chaseTest').shareError = 'AbortError'; });
      await share.click();
      await expect(best.locator('.intercept-feedback')).toBeEmpty();
      await page.evaluate(() => { Reflect.get(window, 'chaseTest').shareError = 'NotAllowedError'; });
      await share.click();
      await expect(best.locator('.intercept-feedback')).toHaveText("Couldn't share this stop.");
    }
    await expect(best.locator('.intercept-panel')).toContainText(es ? 'Nunca tu ubicación.' : 'Never your location.');
    expect(shared?.title).toContain('Oak St');
    expect(shared?.url).toBe(`https://www.google.com/maps/search/?api=1&query=${destination}`);

    const next = screen.locator('.follow-stop').nth(1);
    await next.getByRole('button', { name: es ? /^Interceptar/ : /^Intercept/ }).click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(next.locator('.intercept-panel')).toContainText(es ? /Autobús.*tú.*min de margen/ : /Bus.*you.*min to spare/);
    await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

    const stop = screen.getByRole('button', { name: es ? 'Dejar de usar mi ubicación' : 'Stop using my location', exact: true });
    await stop.focus();
    await page.keyboard.press('Enter');
    await expect(start).toBeFocused();
    await expect(card).toHaveCount(0);
    await expect(next.locator('.intercept-panel')).not.toContainText(es ? 'min de margen' : 'min to spare');
    expect(await page.evaluate(() => Reflect.get(window, 'chaseTest').stops)).toBe(1);
    await next.getByRole('button', { name: es ? /^Esperar en esta parada/ : /^Wait at this stop/ }).click();
    await expect(page.locator('.bus-lock')).toContainText(es ? 'Esperando en esta parada' : 'Waiting at this stop');
    await expect(page.locator('.bus-lock')).toContainText('Oak St');

    const storage = await page.evaluate(() => JSON.stringify(Object.entries(localStorage)));
    for (const value of Object.values(chasePhone).map(String)) {
      for (const request of traffic) {
        expect(request.url).not.toContain(value);
        expect(request.body).not.toContain(value);
      }
      expect(storage).not.toContain(value);
      expect(href.href).not.toContain(value);
      expect(JSON.stringify(shared)).not.toContain(value);
    }
  });
}

for (const denied of [true, false]) {
  test(`${denied ? 'denied location' : 'accuracy worse than 100 meters'} keeps bus stops usable`, async ({ page }) => {
    const screen = await follow(page, 'en', 101, denied);
    await screen.getByRole('button', { name: 'Catch it by car' }).click();
    await expect(screen.locator('.chase-card')).toContainText(denied
      ? 'Location is off for Dale in your phone settings.' : "Your location isn't exact enough yet.");
    await expect(screen.locator('.chase-stop-toggle')).toHaveCount(0);
    if (denied) {
      await screen.locator('.chase-card').getByRole('button', { name: 'Try again' }).click();
      await expect.poll(() => page.evaluate(() => Reflect.get(window, 'chaseTest').watches)).toBe(2);
      await screen.getByRole('button', { name: 'Close', exact: true }).click();
      await expect(screen.locator('.chase-card')).toHaveCount(0);
      await screen.getByRole('button', { name: 'Catch it by car' }).click();
    }
    await screen.locator('.follow-stop').nth(1).getByRole('button', { name: /Intercept/ }).click();
    await expect(screen.getByRole('link', { name: 'Open in Google Maps' })).toBeVisible();
  });
}

test('retries a failed road download and removes recommendations as the fix ages out', async ({ page }) => {
  let downloads = 0;
  await page.route(roadRequest, route => ++downloads === 1 ? route.fulfill({ status: 503 }) : route.continue());
  const screen = await follow(page, 'en');
  await screen.getByRole('button', { name: 'Catch it by car' }).click();
  const card = screen.locator('.chase-card');
  await expect(card).toContainText("Couldn't load driving times.");
  await card.getByRole('button', { name: 'Try again' }).click();
  await expect(card.locator('.chase-best')).toContainText('Oak St');
  expect(downloads).toBe(2);
  await page.clock.fastForward(31_000);
  await expect(card).toContainText('Your location is too old.');
  await expect(card.locator('.chase-stop-toggle')).toHaveCount(0);
  await expect(card).not.toContainText('min to spare');
});

test('a new phone fix after the map settles does not ask for more map tiles', async ({ page }) => {
  let tileReads = 0, pending = 0, lastTileActivity = 0;
  const isTile = (url: string) => url.endsWith('.pmtiles');
  page.on('request', request => {
    if (isTile(request.url())) { tileReads++; pending++; lastTileActivity = Date.now(); }
  });
  const tileDone = (request: { url: () => string }) => {
    if (isTile(request.url())) { pending--; lastTileActivity = Date.now(); }
  };
  page.on('requestfinished', tileDone);
  page.on('requestfailed', tileDone);
  const tile = page.waitForResponse(response => response.url().endsWith('.pmtiles') && response.status() === 206);
  const screen = await follow(page, 'en');
  await tile;
  await expect(screen.locator('.route-map canvas')).toBeVisible();
  await screen.getByRole('button', { name: 'Show me and how soon it reaches me' }).click();
  await expect(screen.locator('.follow-map-me')).toContainText('Oak St');
  await expect.poll(() => pending === 0 && Date.now() - lastTileActivity >= 500).toBe(true);
  const before = tileReads;
  await page.evaluate(({ lat, lon }) => Reflect.get(window, 'chaseTest').update(lat, lon), chaseRoadStops.D4);
  await expect(screen.locator('.follow-map-me')).toContainText('Park & Ride');
  // The map work and any range read can be asynchronous after the phone callback.
  await page.waitForTimeout(750);
  expect(tileReads).toBe(before);
});
