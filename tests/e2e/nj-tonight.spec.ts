import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { NY_API } from '../helpers/nyNow';
import type { Dataset } from '../../src/domain/types';

test.use({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });

// Synthetic names; the stop ids are real keys of the tonight-only car-time table.
const hm = (h: number, m: number) => (h * 60 + m) * 60;
const ds: Dataset = {
  meta: { demo: false, realtime: { provider: 'njt-bus-g2' }, source: 'Synthetic Schedule', feedVersion: 'synthetic-nj', builtAt: '2026-12-01T10:00:00Z', timezone: 'America/New_York' },
  routes: [{ id: 'r164', shortName: '164', longName: 'Example Express' }, { id: 'r165', shortName: '165', longName: 'Example Local' }],
  stops: [
    { id: 'pabt', name: 'Port Authority Bus Terminal', terminal: 'PABT' },
    { id: '13332', name: 'Example Avenue South', city: 'Example Town', lat: 40.88, lon: -74.04 },
    { id: '12275', name: 'Example Avenue North', lat: 40.89, lon: -74.04 },
    { id: '32700', name: 'Example Target Stop', lat: 40.88, lon: -74.05 },
    { id: 'far', name: 'Example Far Stop', lat: 41, lon: -74.2 },
  ],
  patterns: [
    { id: 'slow', routeId: 'r164', stopIds: ['pabt', '13332', '12275', 'far'], directionId: 1, headsign: '164 EXAMPLE' },
    { id: 'fast', routeId: 'r165', stopIds: ['pabt', '12275', 'far'], directionId: 1, headsign: '165 EXAMPLE' },
    { id: 'away', routeId: 'r165', stopIds: ['pabt', 'far'], directionId: 1, headsign: '165 FAR' },
  ],
  trips: [
    { id: 'slow', patternId: 'slow', serviceId: 'daily', times: [hm(23, 45), hm(24, 15), hm(24, 20), hm(24, 30)], arrivals: [hm(23, 45), hm(24, 15), hm(24, 20), hm(24, 30)] },
    { id: 'fast', patternId: 'fast', serviceId: 'daily', times: [hm(23, 50), hm(24, 5), hm(24, 30)], arrivals: [hm(23, 50), hm(24, 5), hm(24, 30)] },
    { id: 'away', patternId: 'away', serviceId: 'daily', times: [hm(23, 41), hm(24, 30)], arrivals: [hm(23, 41), hm(24, 30)] },
  ],
  calendars: { daily: { days: [true, true, true, true, true, true, true], start: '20260101', end: '20271231', added: [], removed: [] } },
};

const words = {
  en: { button: 'Get Me The Fuck To New Jersey', title: 'Fastest buses tonight', scheduled: 'Scheduled times',
    rows: [['165', 'Arrives home approx. 12:10 AM', 'Leaves Port Authority at 11:50 PM', 'Get off at 12:05 AM at Example Avenue North', 'Then about 5 min by car (2.3 mi)'],
      ['164', 'Arrives home approx. 12:20 AM', 'Leaves Port Authority at 11:45 PM', 'Get off at 12:15 AM at Example Avenue South, Example Town', 'Then about 6 min by car (3.0 mi)']],
    credit: 'OpenStreetMap contributors' },
  es: { button: 'Llévame a Nueva Jersey ya, carajo', title: 'Los autobuses más rápidos esta noche', scheduled: 'Horarios programados',
    rows: [['165', 'Llega a casa aprox. a las 12:10 a.m.', 'Sale de Port Authority a las 11:50 p.m.', 'Bájate a las 12:05 a.m. en Example Avenue North', 'Luego unos 5 min en carro (2.3 mi)'],
      ['164', 'Llega a casa aprox. a las 12:20 a.m.', 'Sale de Port Authority a las 11:45 p.m.', 'Bájate a las 12:15 a.m. en Example Avenue South, Example Town', 'Luego unos 6 min en carro (3.0 mi)']],
    credit: 'colaboradores de OpenStreetMap' },
};

async function setup(page: Page, lang: 'en' | 'es', skin = 'clean', gates?: unknown) {
  await page.addInitScript(([language, look]) => {
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang: language, skin: look, theme: 'light', count: 3 }));
  }, [lang, skin] as const);
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.protocol === 'http:' && url.hostname === 'localhost') return route.continue();
    if (url.origin !== NY_API) return route.abort();
    if (url.pathname === '/v1/schedule') return route.fulfill({ json: ds, headers: { 'access-control-allow-origin': '*' } });
    if (url.pathname === '/v1/gates' && gates) return route.fulfill({ json: gates, headers: { 'access-control-allow-origin': '*' } });
    return route.fulfill({ status: 503, json: { error: 'fixture_unavailable' }, headers: { 'access-control-allow-origin': '*' } });
  });
}

for (const lang of ['en', 'es'] as const) {
  const s = words[lang];
  test(`red button opens tonight's buses, earliest arrival first, in ${lang}`, async ({ page }) => {
    await setup(page, lang);
    await page.goto('/ny-now-test/?live=1&now=2026-12-04T23:40');
    const button = page.getByRole('button', { name: s.button, exact: true });
    await expect(button).toBeVisible();
    // It is the first thing on the page and it is red.
    expect(await button.evaluate(b => [b === document.querySelector('main')!.firstElementChild, getComputedStyle(b).backgroundColor])).toEqual([true, 'rgb(200, 16, 46)']);
    await button.click();
    await expect(page.getByRole('heading', { name: s.title })).toBeVisible();
    await expect(page.getByText(s.scheduled, { exact: true })).toBeVisible();
    const rows = page.locator('.nj-tonight-list > li');
    await expect(rows).toHaveCount(2);
    for (const [i, row] of s.rows.entries()) {
      for (const text of row) await expect(rows.nth(i)).toContainText(text);
    }
    await expect(page.locator('.nj-tonight-credit')).toContainText(s.credit);
    expect(await page.evaluate(() => [innerWidth, document.documentElement.scrollWidth])).toEqual([390, 390]);
    const { violations } = await new AxeBuilder({ page }).include('main').withTags(['wcag2a', 'wcag2aa']).analyze();
    expect(violations).toEqual([]);
    if (process.env.DALE_NJ_SCREENSHOTS) await page.screenshot({ path: `${process.env.DALE_NJ_SCREENSHOTS}/nj-tonight-${lang}.png`, fullPage: true });
    // A row opens that bus, like any departure row.
    await rows.nth(0).getByRole('button').click();
    await expect(page.locator('.nj-tonight')).toHaveCount(0);
  });
}

// A gate NJ Transit posted shows on the tonight row, with its source, as on every other screen (Dec 5, 2026).
const gatePosted = { en: ['Gate 222, door 3', 'NJ Transit'], es: ['Puerta 222, acceso 3', 'NJ Transit'] };
for (const lang of ['en', 'es'] as const) {
  test(`a posted gate shows on the tonight row, in ${lang}`, async ({ page }) => {
    await setup(page, lang, 'clean', { v: 1, schemaVersion: 1, feedVersion: ds.meta.feedVersion,
      postings: [{ tripInstanceId: 'fast@20261204', boardingIndex: 0, gate: '222', door: '3', source: 'njt-departurevision', ageMs: 5_000 }] });
    await page.goto('/ny-now-test/?live=1&now=2026-12-04T23:40');
    await page.getByRole('button', { name: words[lang].button, exact: true }).click();
    const rows = page.locator('.nj-tonight-list > li');
    await expect(rows).toHaveCount(2);
    const posted = rows.nth(0).locator('.dep-gate[data-status="posted"]');
    for (const text of gatePosted[lang]) await expect(posted).toContainText(text);
    // The other bus has no posting, so its gate stays unconfirmed.
    await expect(rows.nth(1).locator('.dep-gate[data-status="unknown"]')).toHaveCount(1);
    expect(await page.evaluate(() => [innerWidth, document.documentElement.scrollWidth])).toEqual([390, 390]);
  });
}

for (const now of ['2026-12-04T16:59', '2026-12-05T12:00']) {
  test(`red button is gone outside tonight (${now})`, async ({ page }) => {
    await setup(page, 'en');
    await page.goto(`/ny-now-test/?live=1&now=${now}`);
    await expect(page.getByRole('button', { name: 'Find a stop' })).toBeVisible();
    await expect(page.locator('.nj-tonight-go')).toHaveCount(0);
  });
}

test('unticking a bus line hides it and is remembered; times and stop are yellow on a dark row', async ({ page }) => {
  await setup(page, 'en');
  await page.goto('/ny-now-test/?live=1&now=2026-12-04T23:40');
  await page.getByRole('button', { name: words.en.button, exact: true }).click();
  const rows = page.locator('.nj-tonight-list > li');
  await expect(rows).toHaveCount(2);
  // Gate status sits on the same line as the leave time.
  const line = rows.nth(0).locator('.nj-tonight-leaves-line');
  await expect(line).toContainText('Leaves Port Authority at 11:50 PM');
  await expect(line.locator('.dep-gate')).toHaveCount(1);
  const colors = await rows.nth(0).evaluate(li => {
    const row = li.querySelector('.nj-tonight-row')!, hl = [...li.querySelectorAll('.nj-hl')].map(e => [e.textContent, getComputedStyle(e).color]);
    const labels = [...li.querySelectorAll('.nj-tonight-arrive, .nj-tonight-leaves, .dep-main > span:nth-child(2)')].map(e => getComputedStyle(e).color);
    return { labels, text: getComputedStyle(row).color, bg: getComputedStyle(row).backgroundColor, hl };
  });
  expect(colors).toEqual({ labels: ['rgb(255, 255, 255)', 'rgb(255, 255, 255)', 'rgb(255, 255, 255)'], text: 'rgb(255, 255, 255)', bg: 'rgb(21, 24, 29)', hl: [
    ['12:10 AM', 'rgb(255, 210, 63)'], ['Port Authority', 'rgb(255, 210, 63)'], ['11:50 PM', 'rgb(255, 210, 63)'],
    ['12:05 AM', 'rgb(255, 210, 63)'], ['Example Avenue North', 'rgb(255, 210, 63)']] });
  const box165 = page.getByRole('checkbox', { name: '165' });
  await expect(box165).toBeChecked();
  await box165.uncheck();
  await expect(rows).toHaveCount(1);
  await expect(rows.nth(0)).toContainText('Leaves Port Authority at 11:45 PM');
  await page.reload();
  await page.getByRole('button', { name: words.en.button, exact: true }).click();
  await expect(page.getByRole('checkbox', { name: '165' })).not.toBeChecked();
  await expect(rows).toHaveCount(1);
  await page.getByRole('checkbox', { name: '164' }).uncheck();
  await expect(page.getByText('Tick at least one bus line to see buses.')).toBeVisible();
  const { violations } = await new AxeBuilder({ page }).include('main').withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(violations).toEqual([]);
});

// Every look (the household look paints bus rows like an amber sign) keeps plain words white and filled-in details yellow.
for (const skin of ['household', 'garden', 'turnpike', 'parkway', 'nyc', 'clean'] as const) {
  test(`tonight rows stay white with yellow details in the ${skin} look`, async ({ page }) => {
    await setup(page, 'en', skin);
    await page.goto('/ny-now-test/?live=1&now=2026-12-04T23:40');
    await page.getByRole('button', { name: words.en.button, exact: true }).click();
    const row = page.locator('.nj-tonight-list > li').nth(0);
    await expect(row).toContainText('Leaves Port Authority at 11:50 PM');
    // Polled: a look's colors can still be fading in when the page opens.
    await expect.poll(() => row.evaluate(li => ({
      labels: [...new Set([...li.querySelectorAll('.nj-tonight-arrive, .nj-tonight-leaves, .dep-main > span:not(.dep-route):not(.nj-tonight-leaves-line), .dep-gate, .small')]
        .map(e => getComputedStyle(e).color))],
      hl: [...new Set([...li.querySelectorAll('.nj-hl')].map(e => getComputedStyle(e).color))],
      bg: getComputedStyle(li.querySelector('.nj-tonight-row')!).backgroundColor,
    }))).toEqual({ labels: ['rgb(255, 255, 255)'], hl: ['rgb(255, 210, 63)'], bg: 'rgb(21, 24, 29)' });
    // Every route number, express or not, is dark on white.
    await expect.poll(() => page.locator('.nj-tonight-list .route-badge').evaluateAll(bs => [...new Set(bs.map(b =>
      `${getComputedStyle(b).backgroundColor}/${getComputedStyle(b).color}`))])).toEqual(['rgb(255, 255, 255)/rgb(21, 24, 29)']);
  });
}

// Owner request (Dec 4, 2026): pick a leaving time instead of now. A time earlier than now means tomorrow.
const when = {
  en: { label: 'Leaving at', now: 'Now', from: 'Buses leaving at 11:47 PM or later', tomorrow: 'Buses leaving at 11:30 PM tomorrow or later',
    none: 'No scheduled buses in the 12 hours after that time.' },
  es: { label: 'Hora de salida', now: 'Ahora', from: 'Autobuses que salen a las 11:47 p.m. o más tarde',
    tomorrow: 'Autobuses que salen mañana a las 11:30 p.m. o más tarde', none: 'No hay autobuses programados en las 12 horas después de esa hora.' },
};
for (const lang of ['en', 'es'] as const) {
  const w = when[lang];
  test(`a chosen leaving time lists the buses from then on, in ${lang}`, async ({ page }) => {
    await setup(page, lang);
    await page.goto('/ny-now-test/?live=1&now=2026-12-04T23:40');
    await page.getByRole('button', { name: words[lang].button, exact: true }).click();
    const rows = page.locator('.nj-tonight-list > li'), box = page.getByLabel(w.label, { exact: true }), now = page.getByRole('button', { name: w.now, exact: true });
    await expect(rows).toHaveCount(2);
    await expect(now).toHaveAttribute('aria-pressed', 'true');
    // The 11:45 PM bus left a minute before the chosen 11:46 PM, so it is not listed.
    await box.fill('23:46');
    await expect(now).toHaveAttribute('aria-pressed', 'false');
    await expect(rows).toHaveCount(1);
    await box.fill('23:47');
    await expect(page.locator('.nj-tonight-from')).toHaveText(w.from);
    await expect(now).toHaveAttribute('aria-pressed', 'false');
    await expect(rows).toHaveCount(1);
    await expect(rows.nth(0)).toContainText(words[lang].rows[0]![2]!);
    expect(await page.evaluate(() => [innerWidth, document.documentElement.scrollWidth])).toEqual([390, 390]);
    const { violations } = await new AxeBuilder({ page }).include('main').withTags(['wcag2a', 'wcag2aa']).analyze();
    expect(violations).toEqual([]);
    if (process.env.DALE_NJ_SCREENSHOTS) await page.screenshot({ path: `${process.env.DALE_NJ_SCREENSHOTS}/nj-tonight-time-${lang}.png`, fullPage: true });
    // Earlier than now: the same time tomorrow night.
    await box.fill('23:30');
    await expect(page.locator('.nj-tonight-from')).toHaveText(w.tomorrow);
    await expect(rows).toHaveCount(2);
    // A morning with no buses says so plainly.
    await box.fill('06:00');
    await expect(page.getByText(w.none, { exact: true })).toBeVisible();
    await now.click();
    await expect(page.locator('.nj-tonight-from')).toHaveCount(0);
    await expect(rows).toHaveCount(2);
  });
}

test('"Now" keeps a bus that left within the last minute, by the real clock, and no longer', async ({ page }) => {
  await setup(page, 'en');
  // 11:46:50 PM: the 11:45 PM bus left 110 seconds ago, so only the 11:50 PM bus is listed.
  await page.goto('/ny-now-test/?live=1&now=2026-12-04T23:46:50-05:00');
  await page.getByRole('button', { name: words.en.button, exact: true }).click();
  const rows = page.locator('.nj-tonight-list > li');
  await expect(rows).toHaveCount(1);
  await expect(rows.nth(0)).toContainText(words.en.rows[0]![2]!);
  // 11:45:50 PM: 50 seconds after it left, it is still listed.
  await page.goto('/ny-now-test/?live=1&now=2026-12-04T23:45:50-05:00');
  await page.getByRole('button', { name: words.en.button, exact: true }).click();
  await expect(rows).toHaveCount(2);
});

for (const lang of ['en', 'es'] as const) {
  test(`a chosen leaving time stays when the rider opens a bus and comes back, in ${lang}`, async ({ page }) => {
    await setup(page, lang);
    await page.goto('/ny-now-test/?live=1&now=2026-12-04T23:40');
    await page.getByRole('button', { name: words[lang].button, exact: true }).click();
    const rows = page.locator('.nj-tonight-list > li'), box = page.getByLabel(when[lang].label, { exact: true });
    await box.fill('23:47');
    await expect(rows).toHaveCount(1);
    await rows.nth(0).getByRole('button').click();
    await expect(page.locator('.nj-tonight')).toHaveCount(0);
    await page.getByRole('button', { name: lang === 'en' ? 'Back' : 'Atrás', exact: true }).click();
    await expect(box).toHaveValue('23:47');
    await expect(page.getByRole('button', { name: when[lang].now, exact: true })).toHaveAttribute('aria-pressed', 'false');
    await expect(rows).toHaveCount(1);
  });
}
