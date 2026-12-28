import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { demoDataset } from '../../src/data/demo';
import { BUCKET_COUNT, summarize, type ConfidenceKey } from '../../src/domain/arrivalConfidence';
import { openMoreDetails } from '../helpers/moreDetails';

test.use({ serviceWorkers: 'block' });

async function lockMapleTrip(page: Page, lang: 'en' | 'es' = 'en', url = '/?now=2026-11-04T07:50&demo') {
  const es = lang === 'es';
  if (es) await page.addInitScript(() => localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang: 'es' })));
  await page.goto(url);
  await page.getByRole('button', { name: es ? 'Buscar parada' : 'Find a stop' }).first().click();
  await page.getByRole('searchbox').fill('90002');
  await page.getByRole('button', { name: /Maple Ave & Main St/ }).click();
  await page.getByRole('button', { name: /Port Authority Bus Terminal/ }).click();
  await page.getByRole('button', { name: es ? 'Guardar viaje' : 'Save trip', exact: true }).first().click();
  await page.locator('.dep').first().click();
  await page.getByRole('button', { name: es ? 'Seguir este autobús' : 'Lock onto this bus' }).click();
  await openMoreDetails(page);
}

test('demo card is labeled sample history, toggles 1 and 5 minutes, and fits a narrow phone', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await lockMapleTrip(page);
  const card = page.locator('.how-sure');
  await expect(card.getByRole('heading', { name: /How sure are we\?/ })).toBeVisible();
  await expect(card.locator('.how-sure-badge')).toHaveText('Demo');
  await expect(card).toContainText('Demo · all sample history');
  await expect(card).toContainText('fictional');
  await expect(card).toContainText('Scheduled for');
  // GPS-derived arrivals are labeled as estimates, never as exact (Codex review on #383).
  await expect(card).toContainText('Arrival (mostly GPS estimates)');
  await expect(card).toContainText('estimated from the bus\'s own GPS positions');
  await expect(card).not.toContainText('Actual arrival');
  await expect(card).not.toContainText(/\bLIVE\b/);
  const five = card.getByRole('button', { name: '5 min' }), one = card.getByRole('button', { name: '1 min' });
  await expect(five).toHaveAttribute('aria-pressed', 'true');
  const fiveRows = await card.locator('.how-sure-bars li').count();
  await one.click();
  await expect(one).toHaveAttribute('aria-pressed', 'true');
  expect(await card.locator('.how-sure-bars li').count()).toBeGreaterThan(fiveRows);
  await expect(card).toContainText('Scroll through every arrival');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const axe = await new AxeBuilder({ page }).include('.how-sure').analyze();
  expect(axe.violations).toEqual([]);
});

test('Spanish card has every label translated', async ({ page }) => {
  await lockMapleTrip(page, 'es');
  const card = page.locator('.how-sure');
  await expect(card.getByRole('heading', { name: /¿Qué tan seguros estamos\?/ })).toBeVisible();
  await expect(card).toContainText('El libro de récords');
  await expect(card).toContainText('Cómo se calcula.');
  await expect(card).toContainText('Llegada (casi siempre estimada por GPS)');
  await expect(card).toContainText('se estiman con las posiciones GPS');
  await expect(card).not.toContainText(/Record book|Scheduled for|trips\b/);
});

test('a stop time Dale estimated is never measured, and nothing is shown as a pattern', async ({ page }) => {
  const ds = structuredClone(demoDataset);
  ds.trips = ds.trips.map((trip) => ({ ...trip, estimated: [1] }));
  await page.route('**/data/corridor.json', (route) => route.fulfill({ json: ds }));
  await page.goto('/?printed=1&now=2026-11-04T07:50');
  await page.getByRole('button', { name: 'Find a stop' }).first().click();
  await page.getByRole('searchbox').fill('90002');
  await page.getByRole('button', { name: /Maple Ave & Main St \((?:to NYC|hacia Nueva York)\)/ }).click();
  await page.getByRole('button', { name: /Port Authority Bus Terminal/ }).click();
  await page.getByRole('button', { name: 'Save trip', exact: true }).first().click();
  await page.locator('.dep').first().click();
  await page.getByRole('button', { name: 'Lock onto this bus' }).click();
  await openMoreDetails(page);
  const card = page.locator('.how-sure');
  await expect(card).toContainText('Not measured for this trip.');
  await expect(card.locator('.how-sure-bars')).toHaveCount(0);
  await expect(card.locator('.how-sure-badge')).toHaveText('Past arrivals');
});

for (const lang of ['en', 'es'] as const) for (const scope of ['hour', 'trip'] as const) {
  test(`Saturday ${scope} history uses the right labels and records (${lang}, 390 px)`, async ({ page }, testInfo) => {
    const es = lang === 'es', pooled = scope === 'hour';
    await page.setViewportSize({ width: 390, height: 900 }); // Neon P3-2: check the pooled lines at the 390 px rider width.
    // Exercise the server-backed card with synthetic schedule and answer fixtures, without enabling requests for pooling.
    const ds = { ...demoDataset, meta: { ...demoDataset.meta, demo: false } };
    await page.route('**/data/corridor.json', (route) => route.fulfill({ json: ds }));
    const key: ConfidenceKey = { route: '165', direction: 0, stopId: 'D2', schedMinute: 14 * 60 + 6, dayType: 'saturday' };
    const c = Array<number>(BUCKET_COUNT).fill(0);
    c[9] = 9; c[16] = 5;
    const measured = summarize({ c, d: '', f: '20260808', l: '20261107',
      w: [300, '20261107', Date.parse('2026-11-07T14:11:00-05:00')],
      b: [-120, '20261031', Date.parse('2026-10-31T14:04:00-04:00')],
      e: [-120, '20261031', Date.parse('2026-10-31T14:04:00-04:00')], u: [0, 0] }, key, 'Synthetic fixture');
    if (measured.state !== 'ready' || measured.scope !== 'trip') throw new Error('Invalid exact trip test fixture');
    const { worst: _worst, best: _best, earliest: _earliest, ...totals } = measured;
    const trip = { ...measured, compared: 'ordinary', stormDate: '20261107', measurement: 'first-official-stopped-at-sample', scheduledDays: { measured: 9, scheduled: 10, from: '2026-09-05', to: '2026-11-07' } };
    const query = new URLSearchParams({ route: '165', stop: 'D2', dir: '0', sched: '14:06', day: 'saturday' });
    await page.route('https://dale-live.test.workers.dev/v1/arrival-confidence?**', (route) => {
      expect(new URL(route.request().url()).searchParams.toString()).toBe(query.toString());
      return route.fulfill({ json: pooled ? { ...totals, scope, days: 7, hour: 14 } : trip });
    });
    await lockMapleTrip(page, lang, '/?printed=1&now=2026-11-07T13:55');
    const card = page.locator('.how-sure');
    const line = card.getByText(es ? 'Según 14 autobuses de sábado programados en esta parada entre las 2 y las 3 p. m.'
      : 'Based on 14 Saturday buses scheduled at this stop between 2 and 3 PM.', { exact: true });
    const arrival = pooled ? (es ? 'Llegada esperada' : 'Expected arrival') : (es ? 'Llegada real' : 'Actual arrival');
    await expect(card.locator('.how-sure-cols')).toContainText(arrival);
    await expect(card.getByRole('list', { name: arrival, exact: true })).toBeVisible();
    const records = card.locator('.how-sure-records');
    if (pooled) {
      await expect(line).toBeVisible();
      await expect(card.locator('.how-sure-lead + .how-sure-help')).toHaveText(await line.innerText());
      await expect(card).toContainText(es ? '64% de 14 autobuses de sábado.' : '64% of 14 Saturday buses.');
      await expect(records).toHaveCount(0);
    } else {
      await expect(line).toHaveCount(0);
      await expect(card).toContainText(es ? '64% de 14 sábados.' : '64% of 14 Saturdays.');
      await expect(records).toContainText(es ? '5 min tarde' : '5 min late');
      await expect(records).toContainText(es ? '2 min antes' : '2 min early');
      await expect(records.locator('.how-sure-record-grid > div').first()).toContainText('2026');
      await expect(records.locator('.how-sure-record-grid > div').last()).toContainText('2026');
      await expect(records.locator('.clock')).toHaveText(es
        ? ['(2:11 p. m.)', '(2:04 p. m.)']
        : ['(2:11 PM)', '(2:04 PM)']);
    }
    await expect(card.getByText(es ? 'Aviso de mal tiempo hoy: los días de tormenta no cuentan en este historial.' : 'Weather warning today: storm days are left out of this history.', { exact: true })).toHaveCount(pooled ? 0 : 1);
    // An older server names nothing, so its numbers are not called ordinary days.
    await expect(card.getByText(es ? 'Basado en sábados normales, sin días de tormenta. Medido en 9 de los últimos 10 sábados programados.'
      : 'Based on ordinary Saturdays, without storm days. Measured on 9 of the last 10 scheduled Saturdays.', { exact: true })).toHaveCount(pooled ? 0 : 1);
    if (pooled) await expect(card).not.toContainText(es ? 'Basado en' : 'Based on ordinary');
    await expect(card.locator('.how-sure-source')).toHaveCount(pooled ? 1 : 2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    if (pooled) expect((await new AxeBuilder({ page }).include('.how-sure').analyze()).violations).toEqual([]);
    await testInfo.attach('How sure card', { body: await card.screenshot(), contentType: 'image/png' });
  });
}

test('too few measured days: the card says how many of the scheduled days were measured', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const ds = { ...demoDataset, meta: { ...demoDataset.meta, demo: false } };
  await page.route('**/data/corridor.json', (route) => route.fulfill({ json: ds }));
  const key: ConfidenceKey = { route: '165', direction: 0, stopId: 'D2', schedMinute: 14 * 60 + 6, dayType: 'saturday' };
  await page.route('https://dale-live.test.workers.dev/v1/arrival-confidence?**', (route) =>
    route.fulfill({ json: { ...summarize(undefined, key, 'Synthetic fixture'), samples: 3, scheduledDays: { measured: 3, scheduled: 8, from: '2026-09-19', to: '2026-11-07' } } }));
  await lockMapleTrip(page, 'en', '/?printed=1&now=2026-11-07T13:55');
  const card = page.locator('.how-sure');
  await expect(card).toContainText('3 of 5 days measured so far for this bus. A pattern appears after 5 days.');
  await expect(card.locator('.how-sure-source')).toHaveText('Measured on 3 of the last 8 scheduled Saturdays.');
  await testInfo.attach('Too few days', { body: await card.screenshot(), contentType: 'image/png' });
});

for (const lang of ['en', 'es'] as const) {
  test(`a holiday with no past year says so (${lang})`, async ({ page }, testInfo) => {
    const es = lang === 'es';
    await page.setViewportSize({ width: 390, height: 900 });
    const ds = { ...demoDataset, meta: { ...demoDataset.meta, demo: false } };
    await page.route('**/data/corridor.json', (route) => route.fulfill({ json: ds }));
    const asked: (string | null)[] = [];
    await page.route('https://dale-live.test.workers.dev/v1/arrival-confidence?**', (route) => {
      const q = new URL(route.request().url()).searchParams;
      asked.push(q.get('date'));
      const [hour, minute] = q.get('sched')!.split(':').map(Number);
      const key: ConfidenceKey = { route: q.get('route')!, direction: Number(q.get('dir')) as 0 | 1, stopId: q.get('stop')!, schedMinute: hour! * 60 + minute!, dayType: q.get('day') as ConfidenceKey['dayType'] };
      return route.fulfill({ json: { ...summarize(undefined, key, 'Synthetic fixture'), compared: 'named:black-friday', pastSeasons: 0, stormDate: '20261127' } });
    });
    await lockMapleTrip(page, lang, '/?printed=1&now=2026-11-27T07:50');
    const card = page.locator('.how-sure');
    await expect(card.locator('.how-sure-lead')).toHaveText(es ? 'Todavía no hay datos de años anteriores para el Black Friday.' : 'No past Black Friday recorded yet.');
    // No history, so nothing was left out of it.
    await expect(card).not.toContainText(es ? 'Aviso de mal tiempo' : 'Weather warning');
    await expect(card).not.toContainText(es ? 'Reuniendo datos' : 'Building confidence');
    expect(new Set(asked)).toEqual(new Set(['20261127']));
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect((await new AxeBuilder({ page }).include('.how-sure').analyze()).violations).toEqual([]);
    await testInfo.attach('Holiday card', { body: await card.screenshot(), contentType: 'image/png' });
  });
}
