import { devices, expect, test } from '@playwright/test';
import type { LatestResponse } from '../../src/domain/latestReadings';
import { strings } from '../../src/ui/i18n';

const api = 'https://dale-live.test.workers.dev';
const now = Date.parse('2026-12-25T17:02:00Z');
const minute = 60_000;
const url = '/?printed=1&now=2026-12-25T12:02';
const body: LatestResponse = {
  v: 1, at: now, sources: [
    { name: 'nws-alerts', group: 'weather', agency: 'National Weather Service', receivedAt: now - 2 * minute, items: [
      { event: 'Sample snow warning', areaDesc: 'Western Bergen; Hudson, NJ', expires: '2026-12-26T10:00:00-05:00', severity: 'Severe' },
    ] },
    { name: 'crossingTimes', group: 'crossings', agency: 'Port Authority', receivedAt: now - 3 * minute, items: [
      { crossingDisplayName: 'Lincoln Tunnel', travelDirection: 'ToNY', routeTravelTime: 12, timeStamp: '11:59 AM' },
    ] },
    { name: 'activeWeather', group: 'incidents', agency: '511NJ', receivedAt: now - 4 * minute, items: [
      { title: 'Ice report', description: '(Weehawken Twp)', pubDate: 'Fri, 25 Dec 2026 16:50:00 GMT' },
    ] },
    { name: 'activeIncidents', group: 'incidents', agency: '511NJ', receivedAt: now - 5 * minute, omitted: 2,
      items: Array.from({ length: 9 }, (_, index) => ({
        title: `Sample road report ${index + 1}`,
        description: index === 8 ? `(Newark) ${'test'.repeat(60)}` : '(Newark) <b>agency text</b>',
        pubDate: new Date(now - (index + 6) * minute).toUTCString(),
      })) },
  ],
};

test.use({ ...devices['Pixel 7'], viewport: { width: 390, height: 820 }, serviceWorkers: 'block' });

for (const lang of ['en', 'es'] as const) {
  test(`opens Storm center from the Stats tab, reads and expands the reports in ${lang}`, async ({ page }) => {
    const es = lang === 'es', title = es ? 'Centro de tormentas' : 'Storm center';
    let reads = 0;
    await page.addInitScript(lang => {
      localStorage.setItem('arriba.settings.v1', JSON.stringify({ skin: 'household', lang, theme: 'light' }));
    }, lang);
    await page.route('**/*', route => new URL(route.request().url()).hostname === 'localhost' ? route.continue() : route.abort());
    await page.route(api + '/v1/latest', route => {
      reads++;
      return route.fulfill({ headers: { 'access-control-allow-origin': '*' }, json: body });
    });
    await page.goto(url);
    await page.getByRole('navigation', { name: es ? 'Principal' : 'Main' }).getByRole('button', { name: es ? 'Datos' : 'Stats', exact: true }).click();
    const entry = page.getByRole('button', { name: es ? 'Tormenta' : 'Storm', exact: true });
    await expect(entry).toBeVisible();
    expect(reads).toBe(0);
    expect((await entry.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await entry.click();

    await expect(page.getByRole('heading', { name: title, level: 1 })).toBeFocused();
    await expect(page.locator('.storm-center h2')).toHaveText(es ? ['Alertas meteorológicas', 'Túneles y puente', 'Carreteras ahora']
      : ['Weather alerts', 'Tunnels and bridge', 'Roads now']);
    const [weather, crossings, roads] = [0, 1, 2].map(index => page.locator('.storm-center .card').nth(index));
    const age = (minutes: number) => es ? `Actualizado hace ${minutes} min` : `Updated ${minutes} min ago`;
    await expect(weather!).toContainText(es ? 'Servicio Meteorológico Nacional' : 'National Weather Service');
    await expect(weather!).toContainText(age(2));
    await expect(weather!).toContainText('Sample snow warning');
    await expect(weather!).toContainText('Bergen, Hudson');
    await expect(weather!).toContainText(es ? 'Severa' : 'Severe');
    await expect(weather!).toContainText(es ? /Aviso hasta: sáb\.? 10:00 a\. m\./i : 'Notice until Sat 10:00 AM');
    await expect(weather!.locator('li').first()).toHaveClass('storm-urgent');
    await expect(crossings!).toContainText('Port Authority');
    await expect(crossings!).toContainText(es ? 'Túnel Lincoln' : 'Lincoln Tunnel');
    await expect(crossings!).toContainText(es ? /hacia NY · 12 min/i : /to NY · 12 min/i);
    await expect(crossings!).toContainText(es ? 'Lecturas de 11:59 a. m.' : 'Readings from 11:59 AM');
    await expect(crossings!).toContainText(es ? 'Tiempo de cruce no disponible' : 'Travel time unavailable');
    await expect(roads!).toContainText('511NJ');
    await expect(roads!).toContainText(age(5));
    await expect(page.locator('footer.foot')).not.toContainText('NJ Transit');
    await expect(roads!.locator('li').first()).toContainText('Ice report');
    await expect(roads!.locator('li').first()).toContainText(es ? 'Publicado 11:50 a. m.' : 'Posted 11:50 AM');
    await expect(roads!.getByText('(Newark) <b>agency text</b>').first()).toHaveAttribute('lang', 'en');
    await expect(roads!).toContainText(es ? 'Se omitieron algunos informes viales.' : 'Some road reports were left out.');

    const last = roads!.getByText('Sample road report 9', { exact: true });
    const showAll = roads!.getByRole('button', { name: es ? 'Mostrar los 10 informes' : 'Show all 10', exact: true });
    await expect(last).toBeHidden();
    expect((await showAll.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await showAll.click();
    await expect(last).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.locator('html').evaluate(element => { element.style.fontSize = '150%'; });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await roads!.getByRole('button', { name: es ? 'Mostrar menos' : 'Show less', exact: true }).click();
    await expect(last).toBeHidden();

    await page.locator('header').getByRole('button', { name: strings[lang].back, exact: true }).click();
    // Back leaves all four pages at once: moving between them adds no steps.
    await expect(page.locator('.data-tabs')).toHaveCount(0);
    await expect(page.locator('.home-toolbar')).toBeVisible();
  });
}

test('retries a failed request and identifies old readings without showing an all-clear', async ({ page }) => {
  let status = 503;
  const stale = { ...body, sources: body.sources.map(source => ({ ...source, receivedAt: now - 16 * minute })) };
  await page.route('**/*', route => new URL(route.request().url()).hostname === 'localhost' ? route.continue() : route.abort());
  await page.route(api + '/v1/latest', route => route.fulfill({
    status, headers: { 'access-control-allow-origin': '*' }, json: status === 200 ? stale : { error: 'synthetic unavailable' },
  }));
  await page.goto(url);
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Stats', exact: true }).click();
  await page.getByRole('button', { name: 'Storm', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Not available right now' })).toBeVisible();
  status = 200;
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  const storm = page.locator('.storm-center');
  await expect(storm.getByText('Not available right now', { exact: true })).toHaveCount(3);
  await expect(storm.getByText('Updated 16 min ago').first()).toBeVisible();
  await expect(storm.getByText('Sample snow warning')).toHaveCount(0);
  await expect(storm.getByText(/No active weather alerts|No road reports for these counties/)).toHaveCount(0);
});
