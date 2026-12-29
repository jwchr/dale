import { expect, test } from '@playwright/test';
import { follow, roadRequest } from '../fixtures/chaseFollow';
import { chasePhone, chaseRoadStops } from '../fixtures/chaseRoads';

test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });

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

    const start = screen.getByRole('button', { name: es ? 'Interceptar' : 'Intercept', exact: true });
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
    const screen = await follow(page, 'en', { accuracy: 101, denied });
    await screen.getByRole('button', { name: 'Intercept', exact: true }).click();
    await expect(screen.locator('.chase-card')).toContainText(denied
      ? 'Location is off for Dale! in your phone settings.' : "Your location isn't exact enough yet.");
    await expect(screen.locator('.chase-stop-toggle')).toHaveCount(0);
    if (denied) {
      await screen.locator('.chase-card').getByRole('button', { name: 'Try again' }).click();
      await expect.poll(() => page.evaluate(() => Reflect.get(window, 'chaseTest').watches)).toBe(2);
      await screen.getByRole('button', { name: 'Close', exact: true }).click();
      await expect(screen.locator('.chase-card')).toHaveCount(0);
      await screen.getByRole('button', { name: 'Intercept', exact: true }).click();
    }
    await screen.locator('.follow-stop').nth(1).getByRole('button', { name: /Intercept/ }).click();
    await expect(screen.getByRole('link', { name: 'Open in Google Maps' })).toBeVisible();
  });
}

test('retries a failed road download and removes recommendations as the fix ages out', async ({ page }) => {
  let downloads = 0;
  await page.route(roadRequest, route => ++downloads === 1 ? route.fulfill({ status: 503 }) : route.continue());
  const screen = await follow(page, 'en');
  await screen.getByRole('button', { name: 'Intercept', exact: true }).click();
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
  await expect(screen.locator('.route-map .maplibregl-canvas')).toBeVisible();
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
