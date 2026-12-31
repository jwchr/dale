import { devices, expect, test } from '@playwright/test';
import type { LatestResponse } from '../../src/domain/latestReadings';
import { strings } from '../../src/ui/i18n';

const api = 'https://dale-live.test.workers.dev';
const now = Date.parse('2026-12-18T17:02:00Z');
const body: LatestResponse = {
  v: 1, at: now, sources: [
    { name: 'crossingTimes', group: 'crossings', agency: 'Port Authority', receivedAt: now - 120_000, items: [
      { crossingDisplayName: 'Lincoln Tunnel', travelDirection: 'ToNY', routeTravelTime: 12, routeTravelTimeHist: 9, timeStamp: '11:59 AM' },
    ] },
    { name: 'crossingAlerts', group: 'crossings', agency: 'Port Authority', receivedAt: now - 60_000, items: [
      { Subject: 'Sample notice', SentMessage: 'High winds.', SentDate: '12/19/2026', SentTime: '02:00:10', state: 'Open' },
    ] },
    { name: 'incidents', group: 'incidents', agency: '511NJ', receivedAt: now - 60_000, omitted: 3, items: [] },
    { name: 'njtBusAdvisories', group: 'transit-notices', agency: 'NJ Transit', items: [], failedAt: now, lastFailure: 'http-error' },
    { name: 'pathArrivals', group: 'path', agency: 'Port Authority', items: [] },
    { name: 'nws-alerts', group: 'weather', agency: 'National Weather Service', items: [] },
  ],
};
test.use({ ...devices['Pixel 7'], viewport: { width: 390, height: 820 }, serviceWorkers: 'block' });

for (const lang of ['en', 'es'] as const) {
  test(`opens Saved data from the Stats tab and retries an unavailable feed in ${lang}`, async ({ page }) => {
    const es = lang === 'es', back = strings[lang].back;
    const title = es ? 'Datos guardados' : 'Saved data', crossing = es ? 'Tiempos de cruce' : 'Crossing times';
    const unavailable = es ? 'Los datos guardados no están disponibles ahora.' : 'Saved data is not available right now.';
    let reads = 0, status = 200;
    await page.addInitScript(lang => {
      localStorage.setItem('arriba.settings.v1', JSON.stringify({ skin: 'household', lang, theme: 'light' }));
    }, lang);
    await page.route('**/*', route => new URL(route.request().url()).hostname === 'localhost' ? route.continue() : route.abort());
    await page.route(api + '/v1/latest', route => {
      reads++;
      return route.fulfill({ status, headers: { 'access-control-allow-origin': '*' },
        json: status === 200 ? body : { error: 'synthetic unavailable' } });
    });
    await page.goto('/?printed=1&now=2026-12-18T12:02');
    await page.getByRole('navigation', { name: es ? 'Principal' : 'Main' }).getByRole('button', { name: es ? 'Datos' : 'Stats', exact: true }).click();
    const entry = page.getByRole('button', { name: es ? 'Guardados' : 'Saved data', exact: true });
    await expect(entry).toBeVisible();
    expect(reads).toBe(0);
    const bounds = await entry.boundingBox();
    expect(bounds!.height).toBeGreaterThanOrEqual(44);
    await entry.click();

    await expect(page.getByRole('heading', { name: title, level: 1 })).toBeFocused();
    for (const name of es ? ['Cruces', 'Incidentes', 'Avisos de transporte', 'PATH', 'Clima']
      : ['Crossings', 'Incidents', 'Transit notices', 'PATH', 'Weather']) {
      await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
    }
    await expect(page.getByText(es ? /Sin datos todavía/ : /No reading yet/).first()).toBeVisible();
    await expect(page.getByText(es ? /Falló el último intento/ : /Last try failed/)).toBeVisible();
    // A feed that never answered shows no item count, so it cannot pass for a quiet feed.
    await expect(page.getByRole('button', { name: es ? /Falló el último intento/ : /Last try failed/ })).not.toContainText(es ? 'elemento' : 'item');
    const row = page.getByRole('button', { name: new RegExp(crossing) });
    await expect(row).toContainText(es ? 'Actualizado hace 2 min' : 'Updated 2 min ago');
    await expect(row).toContainText(es ? '1 elemento' : '1 item');
    expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

    const beforeOpen = reads;
    await row.click();
    await expect(page.getByRole('heading', { name: crossing, level: 1 })).toBeFocused();
    await expect(page.getByText(es ? 'Lincoln Tunnel hacia NY · 12 min (normalmente 9)' : 'Lincoln Tunnel to NY · 12 min (usually 9)')).toBeVisible();
    await expect(page.getByText(es ? '11:59 a. m.' : '11:59 AM', { exact: true })).toBeVisible();
    if (es) await expect(page.getByText('Texto de la agencia, en inglés.')).toBeVisible();
    await expect.poll(() => reads).toBeGreaterThan(beforeOpen);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

    const backButton = page.locator('header').getByRole('button', { name: back, exact: true });
    const listRefresh = page.waitForResponse(api + '/v1/latest');
    await backButton.click();
    await listRefresh;
    await expect(page.getByRole('heading', { name: title, level: 1 })).toBeVisible();
    status = es ? 503 : 404;
    await row.click();
    await expect(page.getByText(unavailable, { exact: true })).toBeVisible();
    status = 200;
    await page.getByRole('button', { name: es ? 'Reintentar' : 'Retry', exact: true }).click();
    await expect(page.getByText(/Lincoln Tunnel .*12 min/)).toBeVisible();
    await backButton.click();
    await backButton.click();
    // Back leaves all four pages at once: moving between them adds no steps.
    await expect(page.locator('.data-tabs')).toHaveCount(0);
    await expect(page.locator('.home-toolbar')).toBeVisible();
  });

  test(`says items were left out instead of showing a quiet feed in ${lang} (Greptile, #482)`, async ({ page }) => {
    const es = lang === 'es';
    await page.addInitScript(lang => {
      localStorage.setItem('arriba.settings.v1', JSON.stringify({ skin: 'household', lang, theme: 'light' }));
    }, lang);
    await page.route('**/*', route => new URL(route.request().url()).hostname === 'localhost' ? route.continue() : route.abort());
    await page.route(api + '/v1/latest', route => route.fulfill({ headers: { 'access-control-allow-origin': '*' }, json: body }));
    await page.goto('/?printed=1&now=2026-12-18T12:02');
    await page.getByRole('navigation', { name: es ? 'Principal' : 'Main' }).getByRole('button', { name: es ? 'Datos' : 'Stats', exact: true }).click();
    await page.getByRole('button', { name: es ? 'Guardados' : 'Saved data', exact: true }).click();
    const row = page.getByRole('button', { name: es ? /Todos los eventos viales de NJ/ : /All NJ road events/ });
    await expect(row).toContainText(es ? '3 elementos' : '3 items');
    await row.click();
    await expect(page.getByText(es ? 'Se omitieron 3 elementos anteriores para que la página no sea muy grande.'
      : '3 older items were left out to keep this page small.')).toBeVisible();
    await expect(page.getByText(es ? 'Nada en la última lectura.' : 'Nothing in the latest reading.')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });
}

test('shows a Port Authority alert at its Eastern time, on its Eastern day', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('arriba.settings.v1', JSON.stringify({ skin: 'household', lang: 'en', theme: 'light' })));
  await page.route('**/*', route => new URL(route.request().url()).hostname === 'localhost' ? route.continue() : route.abort());
  await page.route(api + '/v1/latest', route => route.fulfill({ headers: { 'access-control-allow-origin': '*' }, json: body }));
  await page.goto('/?printed=1&now=2026-12-18T21:02');
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Stats', exact: true }).click();
  await page.getByRole('button', { name: 'Saved data', exact: true }).click();
  await page.getByRole('button', { name: /^Crossing alerts/ }).click();
  await expect(page.getByRole('heading', { name: 'Sample notice' })).toBeVisible();
  // Stamped 02:00:10 UTC on Dec 19, which is 9:00 PM on Dec 18 here.
  await expect(page.locator('dl')).toContainText('Dec 18, 2026 · 9:00 PM');
  await expect(page.locator('dl')).not.toContainText('12/19/2026');
});
