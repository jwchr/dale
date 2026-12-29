// Household dashboard and bottom tab bar (#101 part 2): the LIVE pill, the direction buttons, the tabs, the map's bus
// and phone dots, and every older home feature still one tap away.
import { test, expect, type Page } from '@playwright/test';
import { liveDataset, NOW } from '../helpers/liveBus';
import { LIVE_SOURCE } from '../../src/domain/liveBus';
import { strings } from '../../src/ui/i18n';
import type { DepartureBatch, DepartureReport, DepartureRequest } from '../../src/domain/liveDepartures';
import { useOpenTrip } from './trip-open';

useOpenTrip();

const API = 'https://dale-live.test.workers.dev';
const favorite = { id: 'dash', label: 'My commute', fromStopId: '2', toStopId: '3', routeIds: ['10'] };
type Mode = 'live' | 'gps' | 'parked' | 'failed' | 'cancelled';

// The fixture trip's last stop, Port Authority, where its bus waits before the trip starts at 7:00.
const PARKED = { lat: 40.757, lon: -73.991 };

function batch(queries: DepartureRequest[], mode: Mode, now: number): DepartureBatch {
  const observedAt = now - 20_000;
  const items: DepartureReport[] = queries.map(query => {
    if (query.tripId !== 'T1' || query.serviceDate !== '20261104') return { query };
    const gps = mode === 'gps' || mode === 'parked' ? { gpsObservedAt: now - 15_000, gps: { tripInstanceId: 'T1@20261104', vehicleId: 'bus-A', observedAt: now - 15_000, ...(mode === 'parked' ? PARKED : { lat: 40.875, lon: -74.0425 }) } } : {};
    const cancelled = mode === 'cancelled' ? { cancelledAt: observedAt } : {};
    return { query, updatedAt: observedAt, ...gps, ...cancelled, departure: { stopIndex: query.stopIndex, at: now + 300_000, observedAt, kind: 'departure' }, arrival: { stopIndex: query.toStopIndex, at: now + 2_400_000, observedAt, kind: 'arrival' } };
  });
  return { v: 1, source: LIVE_SOURCE, feedVersion: liveDataset.meta.feedVersion, receivedAt: now, vehicles: { state: 'ok', timestamp: now - 10_000 }, updates: { state: 'ok', timestamp: observedAt }, items };
}

async function setup(page: Page, mode: Mode, lang: 'en' | 'es' = 'en', now = NOW) {
  await page.clock.install({ time: now });
  await page.addInitScript(({ favorite, lang }) => {
    localStorage.setItem('arriba.favorites.v1.g2', JSON.stringify([favorite]));
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang, skin: 'household', theme: 'light', count: 3 }));
  }, { favorite, lang });
  await page.route(API + '/v1/geometry?**', r => r.abort('failed'));
  await page.route(API + '/v1/schedule', r => r.fulfill({ json: liveDataset, headers: { 'access-control-allow-origin': '*' } }));
  await page.route(API + '/v1/departures?**', r => {
    if (mode === 'failed') return r.abort('failed');
    const queries = JSON.parse(new URL(r.request().url()).searchParams.get('q')!) as DepartureRequest[];
    return r.fulfill({ json: batch(queries, mode, now), headers: { 'access-control-allow-origin': '*' } });
  });
  await page.route(API + '/v1/live?**', r => r.abort('failed'));
  await page.goto('/?live=1');
  await expect(page.locator('.dep-board').first()).toBeVisible();
}

const pill = (page: Page) => page.locator('.dash-arrivals .status-pill');

test('the LIVE pill appears only when a shown bus has live NJ Transit data', async ({ page }) => {
  await setup(page, 'live');
  await expect(pill(page)).toHaveAttribute('data-live', 'true');
  await expect(pill(page).locator('.status-word')).toHaveText('Live from NJ Transit');
  await expect(pill(page).locator('.status-age')).toHaveText(/^updated \d+s ago$/);
  // A polite status region: a switch between Scheduled and Live is announced, the board is not read out.
  // The age keeps changing, so it sits outside the part a screen reader announces.
  await expect(pill(page).getByRole('status')).toHaveText(/^Live from NJ Transit\. /);
  await expect(pill(page).getByRole('status').locator('.status-age')).toHaveCount(0);
  await expect(page.locator('.dep-boards > li[data-arrival-kind="live"]').first()).toBeVisible();
  // The green dot flashes slowly, and stays still for riders who asked for less motion.
  const dot = pill(page).locator('.status-dot');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(dot).toHaveCSS('animation-name', 'live-dot-flash');
  await expect(dot).toHaveCSS('animation-duration', '2s');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(dot).toHaveCSS('animation-name', 'none');
});

// D113: no "Scheduled" label. With no word from NJ Transit at all there is no pill; never LIVE.
test('without any NJ Transit answer there is no pill', async ({ page }) => {
  await setup(page, 'failed');
  await expect(pill(page)).toHaveCount(0);
});

test('with an answer but no live prediction the pill counts the time since the last update', async ({ page }) => {
  await setup(page, 'cancelled');
  await expect(pill(page)).toHaveAttribute('data-live', 'false');
  await expect(pill(page)).toHaveText(/^Last update: \d+s ago$/);
  await expect(pill(page)).not.toHaveAttribute('role', 'status');
  await expect(pill(page).locator('.status-age')).toHaveCount(0);
  const first = await pill(page).textContent();
  await page.clock.runFor(5_000);
  await expect(pill(page)).not.toHaveText(first!);
  await expect(pill(page)).not.toContainText('Live');
});

test('the direction buttons switch the saved trip between New York and New Jersey', async ({ page }) => {
  await setup(page, 'failed');
  const ny = page.getByRole('button', { name: 'To New York', exact: true }), nj = page.getByRole('button', { name: 'To New Jersey', exact: true });
  await expect(ny).toHaveAttribute('aria-pressed', 'true');
  await expect(nj).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.dash-from')).toContainText('Main St');
  await nj.click();
  await expect(nj).toHaveAttribute('aria-pressed', 'true');
  await expect(ny).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.dash-from')).not.toContainText(/main st/i);
  await ny.click();
  await expect(page.locator('.dash-from')).toContainText('Main St');
});

test('every tab opens its screen, in English and Spanish', async ({ page }) => {
  await setup(page, 'failed');
  const tab = (name: string) => page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name, exact: true });
  await expect(tab('Dashboard')).toHaveAttribute('aria-current', 'page');
  await tab('Schedules').click();
  await expect(page.getByRole('heading', { name: 'Schedules', level: 1 })).toBeVisible();
  await expect(tab('Schedules')).toHaveAttribute('aria-current', 'page');
  await tab('Routes & stops').click();
  await expect(page.locator('#stop-search')).toBeVisible();
  await tab('PABT gates').click();
  await expect(page.getByRole('heading', { name: 'Port Authority departures', level: 1 })).toBeVisible();
  await expect(page.locator('.pabt-guide > summary')).toHaveText('First time at Port Authority?');
  await tab('Settings').click();
  await expect(page.getByRole('heading', { name: 'Settings', level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'Español', exact: true }).click();
  const tabEs = (name: string) => page.getByRole('navigation', { name: 'Principal' }).getByRole('button', { name, exact: true });
  await expect(tabEs('Ajustes')).toHaveAttribute('aria-current', 'page');
  await tabEs('Inicio').click();
  await expect(page.getByRole('heading', { name: 'Próximas llegadas' })).toBeVisible();
  await tabEs('Horarios').click();
  await expect(page.getByRole('heading', { name: 'Horarios', level: 1 })).toBeVisible();
  await tabEs('Rutas y paradas').click();
  await expect(page.locator('#stop-search')).toBeVisible();
  await tabEs('Puertas PABT').click();
  await expect(page.getByRole('heading', { name: 'Salidas de Port Authority', level: 1 })).toBeVisible();
  await expect(page.locator('.pabt-guide > summary')).toHaveText('¿Primera vez en Port Authority?');
});

test('home actions and the Household walkthrough remain available', async ({ page }) => {
  await setup(page, 'failed');
  const card = page.getByRole('article').first();
  for (const name of ['Leave by', 'Other buses there', 'See bus stop sign']) await expect(card.getByRole('button', { name: new RegExp(name) })).toBeVisible();
  await page.getByRole('navigation').getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'First time riding? How it works', exact: true }).click();
  await expect(page.locator('.guide h1')).toHaveText('Your first ride');
  await page.getByRole('navigation').getByRole('button', { name: 'Dashboard', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Train' })).toBeVisible();
  await page.getByRole('button', { name: /See full-day schedules/ }).click();
  await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
  await page.goBack().catch(() => {});
  // The train board is under Schedules too.
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Schedules', exact: true }).click();
  await page.getByRole('button', { name: /^Train/ }).last().click();
  await expect(page.getByRole('heading', { name: 'Schedules', level: 1 })).toBeHidden();
  await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Schedules', exact: true })).toHaveAttribute('aria-current', 'page');
});

for (const lang of ['en', 'es'] as const) test(`Get me home sits right under Next arrivals, once, and opens its screen (${lang})`, async ({ page }) => {
  await setup(page, 'failed', lang);
  const r = strings[lang].rescue;
  const row = page.locator('.dash-arrivals').getByRole('button', { name: r.otherWays });
  await expect(row).toBeVisible();
  await expect(page.locator('.dash-trip').getByRole('button', { name: r.otherWays })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await row.click();
  await expect(page.locator('.rescue h1')).toBeVisible();
});

test.describe('the home map', () => {
  test.use({ geolocation: { latitude: 40.8705, longitude: -74.0402, accuracy: 20 }, permissions: ['geolocation'] });

  test('shows the official bus position and, only after a tap, the phone’s own location', async ({ page }) => {
    const sent: string[] = [];
    page.on('request', r => { if (r.method() !== 'GET' || /40\.87|74\.04/.test(r.url())) sent.push(r.url()); });
    await setup(page, 'gps');
    const bus = page.getByTestId('map-bus');
    await expect(bus).toHaveAttribute('data-live', 'true');
    await expect(page.locator('.map-bus-status')).toHaveAttribute('data-bus', 'gps');
    // The GPS dot names its source and the age of that GPS report, not of the arrival prediction.
    await expect(page.locator('.map-bus-status')).toContainText(/Position from NJ Transit, 1\d s ago\./);
    // Only the kind of dot is announced (GPS or estimate), never each new position or age.
    await expect(page.locator('.map-status > [role="status"]').first()).toHaveText(/^Bus .+: The bus is shown where GPS last saw it\.$/);
    await expect(page.getByTestId('map-you')).toHaveCount(0);
    await page.getByRole('button', { name: 'Open the map', exact: true }).click();
    // On the street map the bus keeps moving between reports, so the line no longer says it is where GPS last saw it.
    await expect(page.locator('.map-bus-status')).toContainText('Between reports Dale! keeps the bus moving');
    await expect(page.locator('.map-status > [role="status"]').first()).toHaveText(/^Bus .+: Live GPS\. Between reports Dale! keeps the bus moving at its average speed\.$/);
    await expect(page.getByTestId('map-you')).toHaveCount(0);
    const showMe = page.getByRole('button', { name: 'Show me on the map' });
    await expect(showMe).toHaveAttribute('aria-pressed', 'false');
    await showMe.click();
    await expect(page.getByTestId('map-you')).toBeVisible();
    await expect(showMe).toHaveAttribute('aria-pressed', 'true');
    await showMe.click();
    await expect(page.getByTestId('map-you')).toHaveCount(0);
    // The phone's location stays on the device: nothing is stored or sent.
    expect(await page.evaluate(() => Object.values(localStorage).some(v => /40\.870|74\.040/.test(v)))).toBe(false);
    expect(sent).toEqual([]);
  });

  test('a bus waiting at the far end under this trip is not drawn along it', async ({ page }) => {
    await setup(page, 'parked', 'en', Date.parse('2026-11-04T06:40:00-05:00'));
    const status = page.locator('.map-bus-status');
    await expect(status).toHaveAttribute('data-bus', 'not-started');
    await expect(status).toContainText(/7:00\s*AM/);
    await expect(page.getByTestId('map-bus')).toHaveCount(0);
  });

  test('the river’s name stays inside the map', async ({ page }) => {
    await setup(page, 'gps');
    const [map, river] = await Promise.all(['.connection-map', '.connection-map .cm-river'].map(selector => page.locator(selector).first().evaluate(node => node.getBoundingClientRect().toJSON())));
    expect(river.top).toBeGreaterThan(map.top + 2);
    expect(river.bottom).toBeLessThan(map.bottom);
  });

  test('without GPS the bus dot is a labeled timetable estimate', async ({ page }) => {
    await setup(page, 'failed', 'es');
    await expect(page.getByTestId('map-bus')).toHaveAttribute('data-live', 'false');
    await expect(page.locator('.map-bus-status')).toHaveAttribute('data-bus', 'estimate');
    await expect(page.locator('.map-bus-status')).toContainText(/estimad/i);
    await expect(page.locator('.map-status > [role="status"]').first()).toHaveText(/^Autobús .+: .*estimad/i);
  });

  // A phone fix the line map can't use: too old, or too imprecise. Mocked in the page; nothing leaves the device.
  const phoneFix = (page: Page, fix: { accuracy: number; ageMs: number }) => page.addInitScript(({ accuracy, ageMs }) => {
    Object.defineProperty(navigator, 'geolocation', { configurable: true, value: {
      watchPosition: (ok: PositionCallback) => { setTimeout(() => ok({ coords: { latitude: 40.8705, longitude: -74.0402, accuracy }, timestamp: Date.now() - ageMs } as GeolocationPosition), 50); return 1; },
      clearWatch: () => {}, getCurrentPosition: () => {},
    } });
  }, fix);

  for (const lang of ['en', 'es'] as const) {
    const s = lang === 'en'
      ? { showMe: 'Show me on the map', waiting: 'Waiting for a new location from your phone.', cannot: 'The line map can’t place your location on this route right now.', offRoute: /not near/i }
      : { showMe: 'Mostrarme en el mapa', waiting: 'Esperando una nueva ubicación de tu teléfono.', cannot: 'El mapa de la línea no puede ubicarte en esta ruta ahora mismo.', offRoute: /no estás cerca/i };

    test(`an expired phone fix leaves the map until a new one arrives (${lang})`, async ({ page }) => {
      await phoneFix(page, { accuracy: 20, ageMs: 10 * 60_000 });
      await setup(page, 'gps', lang);
      await page.getByRole('button', { name: strings[lang].dash.openMap, exact: true }).click();
      await page.getByRole('button', { name: s.showMe }).click();
      await expect(page.locator('.map-you-status')).toHaveText(s.waiting);
      await expect(page.locator('.map-you-status + [role="status"], .map-you-status ~ [role="status"]').first()).toHaveText(s.waiting);
      await expect(page.getByTestId('map-you')).toHaveCount(0);
      await expect(page.locator('.map-key-you')).toHaveCount(0);
    });

    test(`an imprecise phone fix is not called off-route (${lang})`, async ({ page }) => {
      await phoneFix(page, { accuracy: 500, ageMs: 0 });
      await setup(page, 'gps', lang);
      await page.getByRole('button', { name: strings[lang].dash.openMap, exact: true }).click();
      await page.getByRole('button', { name: s.showMe }).click();
      await expect(page.locator('.map-you-status')).toContainText(s.cannot);
      await expect(page.locator('.map-you-status')).not.toContainText(s.offRoute);
      await expect(page.getByTestId('map-you')).toHaveCount(0);
    });
  }
});

test('a cancelled next bus stays on the board but is not drawn as the rider’s connection', async ({ page }) => {
  await setup(page, 'cancelled');
  await expect(page.locator('.dep-board').first()).toHaveAttribute('data-cancelled', 'true');
  const connection = page.locator('.dash-connection');
  // The fixture's next bus after the cancelled one carries the connection instead.
  await expect(connection).toHaveAttribute('data-trip', /.+/);
  await expect(connection).not.toHaveAttribute('data-trip', 'T1@20261104');
});

for (const lang of ['en', 'es'] as const) test(`the dashboard keeps separate saved trips and dates tomorrow’s PABT buses (${lang})`, async ({ page }) => {
  await page.addInitScript((lang) => {
    localStorage.setItem('arriba.favorites.v1', JSON.stringify([
      { id: 'a', label: 'Local', fromStopId: 'PABT', toStopId: 'W10', routeIds: ['R165'] },
      { id: 'b', label: 'Turnpike', fromStopId: 'PABT', toStopId: 'W10', routeIds: ['R165T'] }]));
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang, skin: 'household', count: 3, tourSeen: true }));
  }, lang);
  await page.goto('/?printed=1&now=2026-11-04T23:58');
  const local = page.locator('[data-favorite-id="a"]'), turnpike = page.locator('[data-favorite-id="b"]');
  // White on the photo: the general navy heading color made it unreadable.
  await expect(page.locator('.dash-other-title')).toHaveCSS('color', 'rgb(255, 255, 255)');
  await expect(local.locator('.dep .route-badge').first()).toHaveText('165');
  await expect(turnpike.locator('.dep .route-badge').first()).toHaveAttribute('data-express', 'true');
  const date = local.locator('.dep .boarding-clock .dep-date').first();
  await expect(date).toBeVisible();
  await expect(date).toHaveText(lang === 'en' ? '11/5/2026' : '5/11/2026');
});

for (const lang of ['en', 'es'] as const) test(`PABT gate guide: three steps, honest gate notice, walk-through and official links (${lang})`, async ({ page }) => {
  await page.addInitScript((lang) => {
    localStorage.setItem('arriba.favorites.v1', JSON.stringify([{ id: 'a', label: 'Local', fromStopId: 'PABT', toStopId: 'W10', routeIds: ['R165'] }]));
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang, skin: 'household', count: 3, tourSeen: true }));
  }, lang);
  await page.route(API + '/v1/pabt-gates', route => route.abort('failed'));
  await page.goto('/?printed=1&now=2026-11-04T17:00');
  await page.getByRole('navigation', { name: lang === 'en' ? 'Main' : 'Principal' }).getByRole('button', { name: lang === 'en' ? 'PABT gates' : 'Puertas PABT', exact: true }).click();
  const t = strings[lang];
  const guide = page.locator('details.pabt-guide');
  await expect(guide).not.toHaveAttribute('open', '');
  await page.getByText(t.pabtBoard.guide, { exact: true }).click();
  await expect(page.getByRole('heading', { level: 2, name: t.dash.gateGuide.title })).toBeVisible();
  const steps = page.locator('.gg-steps > li');
  await expect(steps).toHaveCount(3);
  // The gate sign in the third picture is translated and never carries a gate number.
  await expect(steps.nth(2).locator('.gg-icon text')).toHaveText(lang === 'en' ? 'GATE' : 'PUERTA');
  await expect(steps.nth(0)).toContainText(lang === 'en' ? 'Find your departure' : 'Encuentra tu salida');
  await expect(page.locator('.gg-num')).toHaveText(['01', '02', '03']);
  // The gate icon never shows a number.
  await expect(page.locator('.gg-icon').nth(2)).not.toContainText(/\d/);
  await expect(page.locator('.gg-notice')).toHaveText(t.dash.gateGuide.unavailable);
  await expect(page.getByRole('link', { name: lang === 'en' ? 'Open official terminal information' : 'Abrir la información oficial de la terminal' }))
    .toHaveAttribute('href', 'https://www.panynj.gov/bus-terminals/en/port-authority.html');
  await expect(page.getByRole('link', { name: lang === 'en' ? 'NJ Transit app & tickets' : 'App y boletos de NJ Transit' })).toHaveAttribute('href', 'https://www.njtransit.com/app');
  // Nothing spills sideways on a narrow phone.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByRole('button', { name: lang === 'en' ? 'Walk me through it' : 'Guíame paso a paso' }).click();
  await expect(page.locator('.guide h1')).toBeVisible();
});

for (const lang of ['en', 'es'] as const) test(`Routes & stops: the saved stop, its routes, a route filter and the next buses with a lock button (${lang})`, async ({ page }) => {
  const t = strings[lang], r = t.dash.routes;
  await page.addInitScript((lang) => {
    localStorage.setItem('arriba.favorites.v1', JSON.stringify([{ id: 'a', label: 'Local', fromStopId: 'PABT', toStopId: 'W10', routeIds: ['R165'] }]));
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang, skin: 'household', count: 3, tourSeen: true }));
  }, lang);
  await page.goto('/?printed=1&now=2026-11-04T17:30');
  await page.getByRole('navigation', { name: t.dash.tabs.label }).getByRole('button', { name: t.dash.tabs.routes, exact: true }).click();
  const card = page.locator('.routes-stop');
  await expect(card.getByRole('heading', { level: 2 })).toHaveText(/Port Authority/);
  // Port Authority is where these trips start, so the buses depart from it (Jeff, Dec 5).
  await expect(card.getByRole('heading', { level: 3, name: t.dash.nextDepartures, exact: true })).toBeVisible();
  await expect(card.getByRole('heading', { name: t.dash.nextArrivals, exact: true })).toHaveCount(0);
  await expect(page.getByRole('group', { name: t.dash.direction })).toBeVisible();
  // Every route the printed timetable runs from this stop to the saved one, counted, never guessed.
  const filter = card.getByRole('combobox', { name: r.filter });
  await expect(filter.locator('option')).toHaveText([r.allRoutes(2), '165', `165 · ${t.gateTurnpikeExpress}`]);
  const rows = card.locator('.routes-boards > li');
  await expect(rows).toHaveCount(3);
  await expect(rows.first()).not.toContainText(t.dash.scheduled);
  await filter.selectOption({ label: '165' });
  await expect(rows.first().locator('.dep-board')).toContainText('165');
  await expect(rows.locator('.route-badge')).toHaveText(['165', '165', '165']);
  await expect(rows.locator('.dep-dest', { hasText: /Turnpike/i })).toHaveCount(0);
  await filter.selectOption('R165T');
  await expect(rows.locator('.route-badge')).toHaveText(['165', '165', '165']);
  await expect(rows.first().locator('.dep-dest')).toContainText(/Turnpike/i);
  await expect(page.locator('body')).not.toContainText('165T');
  await expect(card.getByRole('button', { name: r.fullDayFor(t.commutePabt) })).toBeVisible();
  // The card's title is focused first, and each bus button names its time for screen readers.
  await expect(card.getByRole('heading', { level: 2 })).toBeFocused();
  await expect(rows.first().locator('button.dep')).toContainText(/\d:\d\d/);
  // The other direction has no printed bus: the direction buttons stay so the rider can switch back.
  await page.getByRole('group', { name: t.dash.direction }).locator('[aria-pressed="false"]').click();
  await expect(card).toHaveCount(0);
  await page.getByRole('group', { name: t.dash.direction }).locator('[aria-pressed="false"]').click();
  await expect(card).toBeVisible();
  // The lock button opens that exact bus's trip screen, where the rider confirms the lock.
  await rows.first().getByRole('button', { name: t.lockBus }).click();
  await expect(card).toHaveCount(0);
  await expect(page.getByRole('button', { name: t.lockBus, exact: true })).toBeVisible();
});

// Version stamp rule (Jeff, Dec 17, 2026): version, then the Eastern build date and 24-hour time as YYMMDD HHMM, same in both languages.
const versionPillPattern = /^v\d+\.\d+\.(?:\d+|local) · (\d{6} (?:[01]\d|2[0-3])[0-5]\d)$/;
const versionPillText = { en: versionPillPattern, es: versionPillPattern };

test('the top pill shows the version and YYMMDD HHMM build time, the same in English and Spanish', async ({ page }) => {
  const days: string[] = [];
  for (const lang of ['en', 'es'] as const) {
    await setup(page, 'failed', lang);
    const top = page.locator('.beta-pill');
    await expect(top).toBeVisible();
    await expect(top).toHaveText(versionPillText[lang]);
    await expect(top).not.toContainText(/beta/i);
    days.push((await top.textContent())!.match(versionPillText[lang])![1]!);
  }
  expect(days[0]).toBe(days[1]);
});

// One test per language, so each page has only one settings initializer (CodeRabbit, Dec 5).
for (const lang of ['en', 'es'] as const) test(`the version pill stays at the top right of every tab at 390 px (${lang})`, async ({ page }) => {
  // Jeff (Dec 5, 2026): a version number, the day and the time on the top right of every screen.
  await page.setViewportSize({ width: 390, height: 900 });
  {
    await setup(page, 'failed', lang);
    // Neon Dec05 k: also the train screen, where Back sits beside the pill and space is tightest.
    for (const tab of ['schedules', 'routes', 'gates', 'household', 'dashboard', 'train']) {
      if (tab === 'train') await page.getByRole('button', { name: lang === 'es' ? 'Tren' : 'Train', exact: true }).click();
      else await page.locator(`.tab-bar .tab[data-tab="${tab}"]`).click();
      const pill = page.locator('.beta-pill');
      await expect(pill, `${lang} ${tab}`).toBeVisible();
      await expect(pill).toHaveText(versionPillText[lang]);
      const box = (await pill.boundingBox())!;
      const right = box.x + box.width;
      expect(right, `${lang} ${tab} pill inside the screen`).toBeLessThanOrEqual(390);
      expect(right, `${lang} ${tab} pill near the right edge`).toBeGreaterThanOrEqual(390 - 24);
      // Same top row as the wordmark: a pill pushed onto a second header row would start below the wordmark.
      const mark = (await page.locator('.top .wordmark').boundingBox())!;
      expect(box.x, `${lang} ${tab} pill clear of the wordmark`).toBeGreaterThanOrEqual(mark.x + mark.width);
      expect(box.y, `${lang} ${tab} pill in the top row`).toBeLessThan(mark.y + mark.height);
      expect(box.y + box.height, `${lang} ${tab} pill in the top row`).toBeGreaterThan(mark.y);
    }
  }
});

// The Dec 2 desktop mock-up: buses on the left, the map and the trip on the right, under a header as wide as both.
const box = async (page: Page, selector: string) => (await page.locator(selector).first().boundingBox())!;

test('a wide screen shows the Dashboard in two columns, and other screens keep their phone width', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await setup(page, 'live');
  const direction = await box(page, '.dash-direction'), arrivals = await box(page, '.dash-arrivals');
  const map = await box(page, '.dash-connection'), trip = await box(page, '.dash-trip');
  expect(arrivals.x).toBeCloseTo(direction.x, 0);
  expect(arrivals.y).toBeGreaterThan(direction.y + direction.height);
  expect(map.x).toBeGreaterThan(arrivals.x + arrivals.width);
  expect(map.y).toBeCloseTo(direction.y, 0);
  expect(trip.x).toBeCloseTo(map.x, 0);
  expect(trip.y).toBeGreaterThan(map.y + map.height);
  // Side by side, both columns fit; neither runs off the page.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  // The photo reaches both edges (it is 3 wide by 4 tall, sized by its height).
  const photo = page.locator('.photo-backdrop');
  await expect(photo).toBeVisible();
  const [height, width] = await photo.evaluate((e) => {
    const probe = document.createElement('div');
    probe.style.cssText = `position:absolute;visibility:hidden;height:${getComputedStyle(e).backgroundSize.replace(/^auto /, '')}`;
    e.append(probe);
    const tall = probe.getBoundingClientRect().height;
    probe.remove();
    return [tall, e.getBoundingClientRect().width];
  });
  expect(height * 3 / 4).toBeGreaterThanOrEqual(width);
  const header = await box(page, '.top');
  await page.locator('.tab[data-tab="household"]').click();
  await expect(page.locator('main .dash-arrivals')).toHaveCount(0);
  const main = await box(page, 'main');
  expect(main.width).toBeLessThanOrEqual(528);
  expect(Math.abs(main.x + main.width / 2 - 640)).toBeLessThan(10);
  expect((await box(page, '.top')).width).toBeCloseTo(header.width, 0);
});

test('a phone and a tablet keep one column', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setup(page, 'live');
  const oneColumn = async () => {
    const arrivals = await box(page, '.dash-arrivals'), map = await box(page, '.dash-connection');
    expect(map.x).toBeCloseTo(arrivals.x, 0);
    expect(map.y).toBeGreaterThan(arrivals.y + arrivals.height);
  };
  await oneColumn();
  await page.setViewportSize({ width: 980, height: 800 });
  await oneColumn();
});
