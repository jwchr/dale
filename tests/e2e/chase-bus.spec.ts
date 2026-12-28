import { expect, test, type Page } from '@playwright/test';
import { demoDataset } from '../../src/data/demo';
import { LIVE_SOURCE } from '../../src/domain/liveBus';

const API = 'https://dale-live.test.workers.dev';
const NOW = Date.parse('2026-11-04T07:20:00-05:00');
const TRIP = 'L0-WKDY-420';
const DATE = '20261104';
test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });

async function setup(page: Page, lang: 'en' | 'es', live = false, now = '07:20') {
  await page.addInitScript(({ lang, live }) => {
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang, skin: 'household', theme: 'light' }));
    localStorage.setItem(live ? 'arriba.favorites.v1.g2' : 'arriba.favorites.v1', JSON.stringify([{
      id: 'demo-commute', label: 'Demo commute', fromStopId: 'D1', toStopId: 'PABT', routeIds: ['R165'],
    }]));
  }, { lang, live });
  await page.goto(`/?${live ? 'live' : 'demo'}=1&now=2026-11-04T${now}`);
}

const savedLock = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem('arriba.lock.v1.g2') ?? 'null'));

for (const lang of ['en', 'es'] as const) {
  test(`opens today's departures, follows a unique trip and waits at a later stop (${lang})`, async ({ page }) => {
    await setup(page, lang);
    const es = lang === 'es';
    await expect(page.locator('.demo-banner')).toBeVisible();
    // The 7:00 left 20 minutes ago, so the red Just left card is down; the list of today's buses is still one tap away.
    const justLeft = page.locator('.just-left-all');
    await expect(justLeft).toHaveCount(1);
    await expect(page.locator('.just-left')).toHaveCount(0);
    if (process.env.CHASE_SHOTS) await page.screenshot({ path: `${process.env.CHASE_SHOTS}/departures-${lang}.png` });
    await justLeft.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: es ? 'Autobuses anteriores de hoy' : 'Earlier buses today' })).toBeFocused();
    await expect(page.getByRole('button', { name: es ? 'Atrás' : 'Back', exact: true })).toBeInViewport();
    const rows = page.locator('.earlier-list .earlier-row');
    await expect(rows).toHaveCount(6);
    await expect(rows.first()).toContainText(/7:00/);
    await expect(rows.last()).toContainText(/12:15/);
    if (process.env.CHASE_SHOTS) await page.screenshot({ path: `${process.env.CHASE_SHOTS}/earlier-${lang}.png` });
    await rows.first().focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: es ? '165 hacia New York' : '165 to New York' })).toBeFocused();
    const follow = page.locator('.follow-bus');
    // The rider knows it left: the title goes straight to the map (Jeff, Dec 28, 2026).
    await expect(follow).not.toContainText(es ? /Salió de|Programado para haber salido/ : /Left .* at|Scheduled to have left/);
    await expect(follow.getByRole('heading', { name: es ? 'Próximas paradas' : 'Next stops' })).toBeVisible();
    await expect(follow.getByRole('listitem')).toHaveCount(4);
    // The map is always open on the follow screen, and the phone location stays opt-in (Jeff, Dec 21).
    await expect(follow.getByRole('heading', { name: es ? 'Dónde está el autobús' : 'Where the bus is' })).toBeAttached();
    await expect(follow.locator('.route-map')).toBeVisible();
    // No bus reports yet: the map still opens from behind and above, so the first report does not find it zoomed out.
    await expect(follow.locator('.route-map')).toHaveAttribute('data-pitch', '58');
    await expect(follow.getByRole('button', { name: es ? 'Mostrarme y cuándo llega a mí' : 'Show me and how soon it reaches me' })).toBeVisible();
    const intercept = follow.getByRole('button', { name: es ? /^Interceptar.*Maple/ : /^Intercept.*Maple/ });
    await intercept.focus();
    await page.keyboard.press('Enter');
    await expect(intercept).toBeFocused();
    await expect(intercept).toHaveAttribute('aria-expanded', 'true');
    const wait = follow.getByRole('button', { name: es ? /^Esperar en esta parada.*Maple/ : /^Wait at this stop.*Maple/ });
    expect((await wait.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    if (process.env.CHASE_SHOTS) await page.screenshot({ path: `${process.env.CHASE_SHOTS}/follow-${lang}.png` });
    await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    if (process.env.CHASE_SHOTS) await page.screenshot({ path: `${process.env.CHASE_SHOTS}/follow-large-${lang}.png` });
    await wait.focus();
    await page.keyboard.press('Enter');
    const lock = page.locator('.bus-lock');
    await expect(lock).toContainText(es ? 'Esperando en esta parada' : 'Waiting at this stop');
    await expect(lock).toContainText(/Maple Ave.*7:06|7:06.*Maple Ave/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    const justFollow = lock.getByRole('button', { name: es ? 'Solo seguir' : 'Just follow' });
    await expect(justFollow).toBeVisible();
    await justFollow.click();
    await expect(follow).toBeVisible();
    await follow.getByRole('button', { name: es ? 'Dejar de seguir' : 'Stop following', exact: true }).click();
    await expect(page.locator('.earlier-buses')).toBeVisible();
  });
}

for (const lang of ['en', 'es'] as const) test(`the red Just left card shows for ten minutes after a bus leaves (${lang})`, async ({ page }) => {
  const es = lang === 'es';
  await setup(page, lang, false, '07:10');
  const justLeft = page.getByRole('button', { name: es ? /^Acaba de salir/ : /^Just left/ });
  await expect(justLeft).toHaveCount(1);
  await expect(justLeft).toContainText(/7:00/);
  await expect(justLeft).toContainText(es ? 'hora del horario, sin GPS' : 'schedule time, no GPS');
  // Neon Dec02 a: a schedule-only row still names its source (demo timetable here).
  await expect(justLeft).toContainText(es ? 'Horario de demostración' : 'Demo timetable');
  await setup(page, lang, false, '07:11');
  await expect(page.locator('.just-left-all')).toBeVisible();
  await expect(page.locator('.just-left')).toHaveCount(0);
  await expect(page.locator('.just-left-chase')).toHaveCount(0);
});

test('hides Just left before the first departure of the day', async ({ page }) => {
  await setup(page, 'en', false, '00:01');
  await expect(page.locator('.dep').first()).toBeVisible();
  await expect(page.locator('.just-left')).toHaveCount(0);
});

test('exact locked trip uses the existing live poll and an official passed report keeps choices and backups', async ({ page }) => {
  const requests: URL[] = [];
  const dataset = structuredClone(demoDataset);
  dataset.meta = { ...dataset.meta, demo: false, realtime: { provider: 'njt-bus-g2' } };
  await page.clock.install({ time: NOW });
  const cors = { 'access-control-allow-origin': '*' };
  await page.route(API + '/**', r => r.fulfill({ status: 503, headers: cors }));
  await page.route(API + '/v1/schedule', r => r.fulfill({ json: dataset, headers: cors }));
  await page.route(API + '/v1/live?**', r => {
    const url = new URL(r.request().url());
    requests.push(url);
    const passed = requests.length === 2, missing = requests.length > 2;
    return r.fulfill({ headers: cors, json: {
      v: 1, source: LIVE_SOURCE, feedVersion: dataset.meta.feedVersion, tripInstanceId: `${TRIP}@${DATE}`, receivedAt: NOW,
      vehicles: { state: missing ? 'unavailable' : 'ok' }, updates: { state: missing ? 'unavailable' : 'ok' }, updatedAt: NOW - 20_000,
      observations: missing ? [] : [{ tripInstanceId: `${TRIP}@${DATE}`, vehicleId: 'synthetic-bus', observedAt: NOW - (passed ? 5_000 : 10_000), lat: 40.86, lon: -74.03,
        ...(passed ? { stopCall: { status: 'stopped_at', stopIndex: 2, stopId: 'D3' } } : {}) }],
      predictions: missing ? [] : [{ stopIndex: passed ? 3 : 1, at: NOW + 10 * 60_000, observedAt: NOW - 20_000, kind: 'departure' }],
      skippedStops: [],
    }});
  });
  await setup(page, 'en', true);
  await page.locator('.just-left-all').click();
  await page.getByRole('button', { name: /165 to New York.*7:00/ }).click();
  await expect(page.locator('.follow-bus')).toContainText('NJ Transit prediction');
  expect(await savedLock(page)).toBeNull();
  await page.getByRole('button', { name: /Intercept.*Maple/ }).click();
  await page.getByRole('button', { name: /Wait at this stop.*Maple/ }).click();
  await expect.poll(async () => (await savedLock(page))?.session.phase).toBe('waiting');
  expect(requests).toHaveLength(1);
  // One report so far, so it asks again after 10 seconds.
  await page.clock.runFor(10_000);
  const lock = page.locator('.bus-lock');
  await expect(lock).toContainText('The bus already passed Maple Ave');
  await expect(lock).toContainText('NJ Transit report · 5 sec ago');
  await expect(lock.getByRole('button', { name: 'Intercept', exact: true })).toBeVisible();
  await expect(lock.getByRole('heading', { name: 'Backup buses' })).toBeVisible();
  await expect(lock.getByRole('button', { name: 'Just follow', exact: true })).toBeVisible();
  await expect(lock.getByRole('button', { name: 'I boarded', exact: true })).toBeVisible();
  await expect(lock.getByRole('button', { name: /Intercept.*Oak/ })).toHaveCount(0);
  await expect(lock.getByRole('button', { name: /Wait at this stop.*Oak/ })).toHaveCount(0);
  if (process.env.CHASE_SHOTS) await page.screenshot({ path: `${process.env.CHASE_SHOTS}/passed.png` });
  await lock.getByRole('button', { name: /Intercept.*Park/ }).click();
  await lock.getByRole('button', { name: /Wait at this stop.*Park/ }).click();
  await expect.poll(async () => {
    const saved = await savedLock(page);
    return [saved?.session.phase, saved?.dep.tripId, saved?.dep.serviceDate, saved?.dep.stopIndex, saved?.dep.departs];
  }).toEqual(['waiting', TRIP, DATE, 3, NOW + 4 * 60_000]);
  expect(requests).toHaveLength(2);
  expect(requests.every(url => url.searchParams.get('trip') === TRIP && url.searchParams.get('date') === DATE)).toBe(true);

  await lock.getByRole('button', { name: 'Just follow', exact: true }).click();
  await expect.poll(() => savedLock(page)).toBeNull();
  await page.clock.fastForward(30_000);
  await expect(page.locator('.follow-bus')).toContainText('Bus not reporting');
  await expect(page.locator('.follow-bus')).not.toContainText('NJ Transit prediction');
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.locator('.earlier-buses')).toContainText('Bus not reporting');
  await expect(page.locator('.earlier-buses .earlier-row:is(button)')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'View bus', exact: true })).toBeVisible();
  await page.reload();
  await expect(page.locator('.lock-return')).toHaveCount(0);
});
