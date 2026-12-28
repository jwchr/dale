import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { liveDataset, NOW } from '../helpers/liveBus';
import type { EarlierAnswer } from '../../src/domain/earlierBuses';

const API = 'https://dale-live.test.workers.dev';
test.use({ serviceWorkers: 'block' });
async function setup(page: Page, lang: 'en' | 'es', state: 'ready' | 'empty' | 'off' | 'mixed' | 'estimate' = 'ready',
  options: { allRoutes?: boolean; outbound?: boolean; midnight?: boolean; ambiguous?: boolean; at?: string } = {}) {
  // `at` opens the app at another minute of the same morning; the bus still left at 7:00 and was seen at 7:03.
  const base = options.at ? Date.parse(`2026-11-04T${options.at}:00-05:00`) : NOW;
  const initial = options.midnight ? Date.parse('2026-11-04T23:59:40-05:00') : base;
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
    const q = new URL(r.request().url()).searchParams, generatedAt = options.midnight ? await page.evaluate(() => Date.now()) : base;
    const answer: EarlierAnswer = { v: 1, query: { route: q.get('route')!, stop: q.get('stop')!, direction: Number(q.get('direction')) as 0 | 1 },
      generatedAt, coverageStart: generatedAt - 3600_000, through: generatedAt - 30_000, gap: false,
      items: state === 'empty' ? [] : [{ route: q.get('route')!, direction: Number(q.get('direction')) as 0 | 1,
        stop: { scheduledAt: NOW - 20 * 60_000, evidence: { at: NOW - 17 * 60_000, sourceAt: NOW - 17 * 60_000, kind: 'gps', minutesLate: 3 } },
        portAuthority: { scheduledAt: NOW + 20 * 60_000, evidence: { at: NOW + 26 * 60_000, sourceAt: NOW - 10 * 60_000, kind: 'prediction', minutesLate: 6 } } }] };
    if (options.outbound) for (const bus of answer.items) bus.portAuthority = null;
    if (state === 'estimate') {
      const bus = answer.items[0]!;
      bus.stop.evidence = { at: NOW - 17 * 60_000, sourceAt: NOW - 17 * 60_000, kind: 'gps-estimate', minutesLate: 3 };
      // Never ahead of the minute the app is opened at.
      const arrived = Math.min(NOW, base) - 60_000;
      bus.portAuthority!.scheduledAt = arrived - 4 * 60_000;
      bus.portAuthority!.evidence = { at: arrived, sourceAt: arrived, kind: 'gps-estimate', minutesLate: 4 };
    }
    if (state === 'mixed') {
      const arrived = structuredClone(answer.items[0]!);
      arrived.stop.scheduledAt! -= 60_000;
      arrived.stop.evidence = null;
      arrived.portAuthority!.evidence = { kind: 'gps', at: NOW - 60_000, sourceAt: NOW - 60_000, minutesLate: -21 };
      answer.items.push(arrived);
    }
    return r.fulfill({ json: answer, headers: { 'access-control-allow-origin': '*' } });
  });
  await page.goto(options.midnight ? '/?live=1' : `/?live=1&now=2026-11-04T${options.at ?? '07:20'}`);
}

async function openEarlier(page: Page, lang: 'en' | 'es') {
  // The row under the red card: it stays after the card comes down, ten minutes after the bus left.
  const button = page.getByRole('button', { name: lang === 'es' ? 'Ver todos los que salieron hoy' : 'See all buses that left today' });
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
  await expect(page.locator('.just-left-all')).toBeFocused();
});

for (const lang of ['en', 'es'] as const) test(`outbound history omits the inapplicable terminal (${lang})`, async ({ page }) => {
  await setup(page, lang, 'ready', { outbound: true });
  // The arrow after "See all buses that left today" sits at the row's right edge, not in the middle.
  // On a wide screen, and measured from the arrow's start: a stretched arrow box still ends at the edge.
  await page.setViewportSize({ width: 1280, height: 850 });
  const fromEdge = await page.locator('.just-left-all').evaluate(row => row.getBoundingClientRect().right - row.querySelector('[aria-hidden]')!.getBoundingClientRect().left);
  expect(fromEdge).toBeLessThan(40);
  const card = await openEarlier(page, lang);
  await expect(card.locator('dl dt')).toHaveCount(1);
  await expect(card.locator('dl')).not.toContainText('Port Authority');
});

for (const lang of ['en', 'es'] as const) for (const state of ['ready', 'estimate', 'empty'] as const) test(`the red Just left card comes down ten minutes after the bus left, and the list stays (${state}, ${lang})`, async ({ page }) => {
  const es = lang === 'es', card = page.getByRole('button', { name: es ? /^Acaba de salir/ : /^Just left/ });
  // Seen at the stop at 7:03, or scheduled at 7:00 when there is no GPS: the card is up through 7:13, or 7:10.
  await setup(page, lang, state, { at: state === 'empty' ? '07:10' : '07:13' });
  await expect(card).toContainText(state === 'ready' ? '7:03' : state === 'estimate' ? '~7:03' : '7:00');
  await expect(card).toContainText(state === 'empty' ? (es ? 'hora del horario, sin GPS' : 'schedule time, no GPS') : state === 'estimate' ? (es ? 'Estimado por GPS' : 'GPS estimate') : (es ? 'GPS de NJ Transit' : 'NJ Transit GPS'));
  await page.goto(`/?live=1&now=2026-11-04T${state === 'empty' ? '07:11' : '07:14'}`);
  await expect(page.locator('.just-left-all')).toBeVisible();
  await expect(page.locator('.just-left')).toHaveCount(0);
  await expect(page.locator('.just-left-chase')).toHaveCount(0);
});

for (const lang of ['en', 'es'] as const) test(`refreshes history on the first clock update past Eastern midnight (${lang})`, async ({ page }) => {
  const requested: string[] = [];
  page.on('request', r => { if (r.url().includes('/v1/earlier-buses?')) requested.push(r.url()); });
  await setup(page, lang, 'empty', { midnight: true });
  await expect.poll(() => requested.length).toBe(1);
  await expect(page.locator('.just-left-all')).toBeVisible();
  await page.clock.runFor(30_000);
  await expect.poll(() => requested.length).toBe(2);
  await expect(page.locator('.just-left-all')).toHaveCount(0);
});

for (const lang of ['en', 'es'] as const) for (const state of ['empty', 'off'] as const) test(`schedule remains available when history is ${state} (${lang})`, async ({ page }) => {
  await setup(page, lang, state);
  const card = await openEarlier(page, lang);
  await expect(card.locator('.earlier-row').first()).toContainText(/7:00/);
  await expect(card.getByRole('button', { name: /165.*7:00/ })).toBeVisible();
});

for (const lang of ['en', 'es'] as const) test(`ambiguous and unmatched rows stay plain text (${lang})`, async ({ page }) => {
  await setup(page, lang, 'mixed', { ambiguous: true });
  const es = lang === 'es';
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

for (const lang of ['en', 'es'] as const) test(`GPS estimates show a ~ and their own label at 390px and 200% text (${lang})`, async ({ page }, info) => {
  const es = lang === 'es';
  await setup(page, lang, 'estimate');
  await page.setViewportSize({ width: 390, height: 850 });
  const card = await openEarlier(page, lang);
  await expect(card).toContainText(es ? 'Estimado por GPS: ~7:19' : 'GPS estimate: ~7:19');
  await expect(card.locator('.earlier-row').first()).toContainText('~7:03');
  await expect(card).toContainText(es ? 'estimado con las posiciones del autobús' : 'estimated from bus positions');
  await expect(card).toContainText(es ? '4 min de retraso' : '4 min late');
  await page.screenshot({ path: info.outputPath(`earlier-estimate-${lang}.png`), fullPage: true });
  await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
  expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: info.outputPath(`earlier-estimate-${lang}-200.png`), fullPage: true });
  const axe = await new AxeBuilder({ page }).include('.earlier-buses').analyze();
  expect(axe.violations).toEqual([]);
});
