import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { liveDataset, NOW } from '../helpers/liveBus';
import type { EarlierAnswer } from '../../src/domain/earlierBuses';

const API = 'https://dale-live.test.workers.dev';
test.use({ serviceWorkers: 'block' });
async function setup(page: Page, lang: 'en' | 'es', state: 'ready' | 'empty' | 'off' | 'mixed' = 'ready',
  options: { allRoutes?: boolean; outbound?: boolean; midnight?: boolean; ambiguous?: boolean } = {}) {
  const initial = options.midnight ? Date.parse('2026-11-04T23:59:40-05:00') : NOW;
  await page.clock.install({ time: initial });
  await page.setViewportSize({ width: 320, height: 850 });
  await page.addInitScript(({ lang, options }) => {
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang, skin: 'household', theme: 'light' }));
    localStorage.setItem('arriba.favorites.v1.g2', JSON.stringify([{ id: 'fixture', label: 'Test',
      fromStopId: options.outbound ? '3' : '1', toStopId: options.outbound ? '1' : '3', routeIds: options.allRoutes ? [] : ['10'] }]));
  }, { lang, options });
  const dataset = structuredClone(liveDataset);
  if (options.ambiguous) dataset.trips.push({ ...dataset.trips.find(t => t.id === 'T1')!, id: 'T1-copy' });
  if (options.outbound) for (const p of dataset.patterns) {
    p.stopIds.reverse(); p.directionId = 1; p.headsign = 'Synthetic New Jersey';
  }
  await page.route(API + '/**', r => r.fulfill({ status: 503, body: 'Synthetic unavailable', headers: { 'access-control-allow-origin': '*' } }));
  await page.route(API + '/v1/schedule', r => r.fulfill({ json: dataset, headers: { 'access-control-allow-origin': '*' } }));
  await page.route(API + '/v1/earlier-buses?**', async r => {
    if (state === 'off') return r.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' } });
    const q = new URL(r.request().url()).searchParams, generatedAt = options.midnight ? await page.evaluate(() => Date.now()) : NOW;
    const answer: EarlierAnswer = { v: 1, query: { route: q.get('route')!, stop: q.get('stop')!, direction: Number(q.get('direction')) as 0 | 1 },
      generatedAt, coverageStart: generatedAt - 3600_000, through: generatedAt - 30_000, gap: false,
      items: state === 'empty' ? [] : [{ route: q.get('route')!, direction: Number(q.get('direction')) as 0 | 1,
        stop: { scheduledAt: NOW - 20 * 60_000, evidence: { at: NOW - 17 * 60_000, sourceAt: NOW - 17 * 60_000, kind: 'gps', minutesLate: 3 } },
        portAuthority: { scheduledAt: NOW + 20 * 60_000, evidence: { at: NOW + 26 * 60_000, sourceAt: NOW - 10 * 60_000, kind: 'prediction', minutesLate: 6 } } }] };
    if (options.outbound) for (const bus of answer.items) bus.portAuthority = null;
    if (state === 'mixed') {
      const arrived = structuredClone(answer.items[0]!);
      arrived.stop.scheduledAt! -= 60_000;
      arrived.stop.evidence = null;
      arrived.portAuthority!.evidence = { kind: 'gps', at: NOW - 60_000, sourceAt: NOW - 60_000, minutesLate: -21 };
      answer.items.push(arrived);
    }
    return r.fulfill({ json: answer, headers: { 'access-control-allow-origin': '*' } });
  });
  await page.goto(options.midnight ? '/?live=1' : '/?live=1&now=2026-11-04T07:20');
}

async function openEarlier(page: Page, lang: 'en' | 'es') {
  const button = page.getByRole('button', { name: lang === 'es' ? /^Acaba de salir/ : /^Just left/ });
  await button.focus();
  await page.keyboard.press('Enter');
  const heading = page.getByRole('heading', { name: lang === 'es' ? 'Autobuses anteriores de hoy' : 'Earlier buses today' });
  await expect(heading).toBeFocused();
  return page.locator('.earlier-buses');
}

for (const lang of ['en', 'es'] as const) test(`all-routes history keeps source and terminal detail at 320px and 200% text (${lang})`, async ({ page }) => {
  const es = lang === 'es', requested: string[] = [];
  page.on('request', r => { if (r.url().includes('/v1/earlier-buses?')) requested.push(new URL(r.url()).searchParams.get('route')!); });
  await setup(page, lang, 'ready', { allRoutes: true });
  await expect.poll(() => [...new Set(requested)].sort()).toEqual(['165', '165T']);
  await expect(page.locator('.earlier-buses')).toHaveCount(0);
  const card = await openEarlier(page, lang);
  await expect(card).toContainText(es ? '3 min de retraso' : '3 min late');
  await expect(card).toContainText(es ? 'hace 17 min' : '17 min ago');
  await expect(card).toContainText(es ? 'Predicción de NJ Transit' : 'NJ Transit prediction');
  await expect(card).toContainText(/7:46/);
  await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
  expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  const axe = await new AxeBuilder({ page }).include('.earlier-buses').analyze();
  expect(axe.violations).toEqual([]);
  await page.getByRole('button', { name: es ? 'Atrás' : 'Back', exact: true }).click();
  await expect(page.locator('.just-left')).toBeFocused();
});

for (const lang of ['en', 'es'] as const) test(`outbound history omits the inapplicable terminal (${lang})`, async ({ page }) => {
  await setup(page, lang, 'ready', { outbound: true });
  await expect(page.locator('.just-left')).toContainText(lang === 'es' ? 'GPS de NJ Transit' : 'NJ Transit GPS');
  const card = await openEarlier(page, lang);
  await expect(card.locator('dl dt')).toHaveCount(1);
  await expect(card.locator('dl')).not.toContainText('Port Authority');
});

for (const lang of ['en', 'es'] as const) test(`refreshes history on the first clock update past Eastern midnight (${lang})`, async ({ page }) => {
  const requested: string[] = [];
  page.on('request', r => { if (r.url().includes('/v1/earlier-buses?')) requested.push(r.url()); });
  await setup(page, lang, 'empty', { midnight: true });
  await expect.poll(() => requested.length).toBe(1);
  await expect(page.locator('.just-left')).toBeVisible();
  await page.clock.runFor(30_000);
  await expect.poll(() => requested.length).toBe(2);
  await expect(page.locator('.just-left')).toHaveCount(0);
});

for (const lang of ['en', 'es'] as const) for (const state of ['empty', 'off'] as const) test(`schedule remains available when history is ${state} (${lang})`, async ({ page }) => {
  await setup(page, lang, state);
  const es = lang === 'es';
  await expect(page.locator('.just-left')).toContainText(es ? 'Programado para haber salido' : 'Scheduled to have left');
  const card = await openEarlier(page, lang);
  await expect(card.locator('.earlier-row').first()).toContainText(/7:00/);
  await expect(card.getByRole('button', { name: /165.*7:00/ })).toBeVisible();
});

for (const lang of ['en', 'es'] as const) test(`ambiguous and unmatched rows stay plain text (${lang})`, async ({ page }) => {
  await setup(page, lang, 'mixed', { ambiguous: true });
  const es = lang === 'es';
  await expect(page.locator('.just-left')).toContainText(es ? 'GPS de NJ Transit' : 'NJ Transit GPS');
  const card = await openEarlier(page, lang);
  const ambiguous = card.getByRole('listitem').filter({ hasText: /7:03/ });
  await expect(ambiguous).toContainText(es ? '3 min de retraso' : '3 min late');
  await expect(ambiguous.getByRole('button')).toHaveCount(0);
  await expect(ambiguous.getByRole('link')).toHaveCount(0);
  const unmatched = card.getByRole('listitem').filter({ hasText: /6:59/ });
  await expect(unmatched.getByRole('button')).toHaveCount(0);
  await expect(unmatched).toContainText(es ? 'Programado para haber salido' : 'Scheduled to have left');
  await expect(unmatched).toContainText(/7:19/);
  await expect(card.getByRole('button', { name: /12:10/ })).toBeVisible();
});
