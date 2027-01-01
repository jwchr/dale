import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { NY_API, NY_DATE, NY_NOW, NY_ORIGIN, NY_SAVED_DATE, nyAt, nyDataset, nyPacket, nyTrip, prediction, roadTime } from '../helpers/nyNow';
import { eastOf, HOBOKEN, NEAR, PENN, railFixture, SECAUCUS, streetMap } from '../helpers/railFixture';
import { hasCoordinates } from '../../src/domain/direction';
import type { DepartureRequest } from '../../src/domain/liveDepartures';
import { LIVE_PATH_SOURCE, type LivePathReading } from '../../src/domain/livePath';
import { LIVE_TRAINS_SOURCE, type LiveTrainReading } from '../../src/domain/liveTrains';
import { NY_HOME_KEY, NY_ROADS_KEY, nyRoadKey } from '../../src/data/nyNow';
import { strings } from '../../src/ui/i18n';

test.use({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });

const words = {
  en: { title: 'Get me the fuck to the city now!', entry: 'Get me the fuck to the city now!', gps: 'Live GPS', source: 'Prediction by NJ Transit 40s ago',
    scheduled: 'Scheduled', qualifier: 'scheduled', estimated: 'estimated', fastest: 'Fastest', leave: 'Leave at', arrive: 'Arrive by', time: 'Time',
    home: 'Home', denied: "Can't get your location. Turn on location for this site or use Home.", deniedNoHome: "Can't get your location. Turn on location for this site.",
    leaveHome: 'Leave home', leaveHere: 'Leave from here', leaveNow: 'Leave now', tomorrow: 'tomorrow',
    failed: 'Road times unavailable', unknown: 'Travel time unknown', date: 'Road times from Nov 30', map: 'Report a map error',
    save: 'Save where I am as Home', other: 'Other buses there',
    privacy: "Get me to New York sends your exact location through Dale!'s server to FOSSGIS (routing.openstreetmap.de) to get walking times, and driving times when the road map on your phone can't give them. Dale! keeps none of it; FOSSGIS keeps it in its server log.",
    osm: 'OpenStreetMap contributors',
    foot: 'Road times: estimated from road speeds, no traffic. Data © OpenStreetMap contributors (ODbL), routing by FOSSGIS.' },
  es: { title: '¡Llévame a la ciudad ya!', entry: '¡Llévame a la ciudad ya!', gps: 'GPS en vivo', source: 'Predicción de NJ Transit hace 40s',
    scheduled: 'Programado', qualifier: 'programado', estimated: 'estimada', fastest: 'Más rápido', leave: 'Salir a las', arrive: 'Llegar antes de', time: 'Hora',
    home: 'Casa', denied: 'No podemos obtener tu ubicación. Activa la ubicación para este sitio o usa Casa.', deniedNoHome: 'No podemos obtener tu ubicación. Activa la ubicación para este sitio.',
    leaveHome: 'Sal de casa', leaveHere: 'Sal de aquí', leaveNow: 'Sal ahora', tomorrow: 'mañana',
    failed: 'Tiempos de recorrido no disponibles', unknown: 'Tiempo de viaje desconocido', date: 'Tiempos de recorrido del 30 de nov.', map: 'Reportar un error del mapa',
    save: 'Guardar donde estoy como Casa', other: 'Otros autobuses hacia allá',
    privacy: 'Llévame a Nueva York envía tu ubicación exacta a FOSSGIS (routing.openstreetmap.de) a través del servidor de Dale! para obtener los tiempos a pie, y los tiempos en auto cuando el mapa de tu teléfono no puede darlos. Dale! no guarda nada; FOSSGIS la guarda en el registro de su servidor.',
    osm: 'colaboradores de OpenStreetMap',
    foot: 'Tiempos de recorrido: estimados por la velocidad de las vías, sin tráfico. Datos © colaboradores de OpenStreetMap (ODbL), rutas de FOSSGIS.' },
};

const ds = nyDataset(2, [
  nyTrip('early', [9, 12, 30]),
  nyTrip('fast', [27, 38], 'express'),
  nyTrip('boarding-only', [40, 43, 60]),
  nyTrip('arrival-only', [42, 45, 67]),
  nyTrip('gps-live', [48, 54, 70]),
  ...Array.from({ length: 16 }, (_, i) => nyTrip('scheduled-' + i, [48 + i, 50 + i, 82 + i])),
]);
// Fixture times are minutes since 7 AM on Dec 4, including GTFS times past midnight.
const overnight = nyDataset(2, [
  nyTrip('same-evening', [1006, 1009, 1018]),
  { ...nyTrip('crosses-midnight', [1021, 1022, 1045]), estimated: [0] },
  nyTrip('leaves-after-midnight', [1030, 1032, 1060]),
  nyTrip('arrives-two-days-later', [1007, 1010, 2485]),
]);
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type' };
const appRoute = '/ny-now-test/?live=1&now=2026-12-04T07:00';
const saved = { key: nyRoadKey(NY_ORIGIN, ds.stops.filter(hasCoordinates).filter(stop => stop.id === 'stop-0' || stop.id === 'stop-1')),
  answer: { askedAt: NY_SAVED_DATE, source: 'FOSSGIS OSRM', stops: [roadTime('stop-0'), roadTime('stop-1', 6, 1448, null)] } };

async function setup(page: Page, language: 'en' | 'es' = 'en', {
  schedule = ds, theme = 'light', rail, roads, ...config
}: { failure?: boolean; gpsDenied?: boolean; gpsSlow?: boolean; home?: boolean; oldHome?: boolean; schedule?: typeof ds; theme?: 'light' | 'system'; rail?: unknown; roads?: Buffer } = {}) {
  await page.addInitScript(({ language, theme, origin, config, homeKey, roadsKey, saved }) => {
    localStorage.setItem('arriba.favorites.v1.g2', JSON.stringify([
      { id: 'ny', label: 'Example commute', fromStopId: 'stop-0', toStopId: 'pabt', routeIds: ['r165'] },
    ]));
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang: language, skin: 'clean', theme, count: 3 }));
    if (config.home || config.oldHome) localStorage.setItem(homeKey, JSON.stringify(origin));
    if (config.home || config.oldHome) localStorage.setItem(roadsKey, JSON.stringify(config.oldHome ? {
      ...saved, answer: { ...saved.answer, askedAt: Date.parse('2026-10-01T15:00:00Z') },
    } : saved));
    Object.defineProperty(navigator.geolocation, 'getCurrentPosition', {
      value: (success: PositionCallback, denied: PositionErrorCallback, options: PositionOptions) => {
        if (!options.enableHighAccuracy || options.timeout !== 10_000) throw new Error('Wrong GPS options');
        if (config.gpsDenied) denied({ code: 1 } as GeolocationPositionError);
        else if (config.gpsSlow) denied({ code: 3 } as GeolocationPositionError);
        else success({ coords: { latitude: origin.lat, longitude: origin.lon } } as GeolocationPosition);
      },
    });
  }, { language, theme, origin: NY_ORIGIN, config, homeKey: NY_HOME_KEY, roadsKey: NY_ROADS_KEY, saved });
  const requests = { roads: 0, live: 0 };
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.protocol === 'http:' && url.hostname === 'localhost') return route.fallback(); // Lets the made-up timetable and road map below answer.
    if (url.origin !== NY_API) return route.abort();
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (url.pathname === '/v1/schedule') return route.fulfill({ json: schedule, headers: cors });
    if (url.pathname === '/v1/road-times') {
      requests.roads++;
      const query = route.request().postDataJSON();
      expect(query.origin).toEqual(NY_ORIGIN);
      expect(query.stops.map((stop: { id: string }) => stop.id)).toEqual(['stop-0', 'stop-1']);
      return config.failure ? route.fulfill({ status: 503, json: { error: 'routing_unavailable' }, headers: cors }) :
        route.fulfill({ json: saved.answer, headers: cors });
    }
    if (url.pathname === '/v1/departures') {
      requests.live++;
      const queries: DepartureRequest[] = JSON.parse(url.searchParams.get('q')!);
      const json = nyPacket(schedule, queries, q => {
        const observed = nyAt(-2/3);
        if (q.tripId === 'boarding-only') return { updatedAt: observed, departure: prediction(nyAt(46 + q.stopIndex), q.stopIndex) };
        if (q.tripId === 'arrival-only') return { updatedAt: observed, arrival: prediction(nyAt(66), q.toStopIndex, 'arrival') };
        if (q.tripId === 'gps-live') return { updatedAt: observed, departure: prediction(nyAt(50 + q.stopIndex), q.stopIndex),
          arrival: prediction(nyAt(69), q.toStopIndex, 'arrival'), gpsObservedAt: observed,
          gps: { tripInstanceId: q.tripId + '@' + q.serviceDate, vehicleId: 'fixture-bus', observedAt: observed, ...NY_ORIGIN } };
        if (q.tripId === 'scheduled-0') return { updatedAt: observed, gpsObservedAt: observed,
          gps: { tripInstanceId: q.tripId + '@' + q.serviceDate, vehicleId: 'fixture-bus-2', observedAt: observed, ...NY_ORIGIN, via: 'busdv2' } };
        return {};
      });
      return route.fulfill({ json, headers: cors });
    }
    return route.fulfill({ status: 503, json: { error: 'fixture_unavailable' }, headers: cors });
  });
  // The made-up origin is near real stations, so the real timetable is never used here. The road map loads in a web worker.
  await page.context().route('**/data/rail.json', route => rail ? route.fulfill({ json: rail }) : route.fulfill({ status: 404 }));
  await page.context().route('**/data/roads.dat*', route => roads ? route.fulfill({ body: roads, contentType: 'application/octet-stream' }) : route.fulfill({ status: 404 }));
  return requests;
}

const card = (page: Page, id: string) => page.locator('.ny-list').locator(`[data-trip-instance="${id}@${NY_DATE}"]`);
const capture = async (page: Page, name: string) => {
  if (process.env.DALE_NY_SCREENSHOTS) await page.screenshot({ path: `${process.env.DALE_NY_SCREENSHOTS}/${name}.png`, fullPage: true });
};

for (const lang of ['en', 'es'] as const) {
  const s = words[lang];
  test(`${lang} uses Leave from here until the leave time is one minute away`, async ({ page }) => {
    await setup(page, lang);
    await page.goto('/ny-now-test/?live=1&now=2026-12-04T07:05');
    await page.getByRole('button', { name: s.entry, exact: true }).click();

    const later = card(page, 'fast').locator('.ny-step').first();
    await expect(later.locator('time')).toHaveAttribute('datetime', '2026-12-04T12:24:00.000Z');
    await expect(later.getByText(s.leaveHere)).toBeVisible();
    await expect(later.getByText(s.leaveNow)).toHaveCount(0);

    const oneMinute = card(page, 'early').locator('.ny-step').first();
    await expect(oneMinute.locator('time')).toHaveAttribute('datetime', '2026-12-04T12:06:00.000Z');
    await expect(oneMinute.getByText(s.leaveNow)).toBeVisible();
    await expect(oneMinute.getByText(s.leaveHere)).toHaveCount(0);
    await oneMinute.scrollIntoViewIfNeeded();
    await capture(page, `ny-${lang}-leave-now`);
  });

  test.describe(`${lang} with the browser set to UTC`, () => {
    test.use({ timezoneId: 'UTC' });

    test('tags only tomorrow in New York and fits at 390px in light and dark', async ({ page }) => {
      await setup(page, lang, { schedule: overnight, theme: 'system' });
      await page.goto('/ny-now-test/?live=1&now=2026-12-04T23:40');
      await page.getByRole('button', { name: s.entry, exact: true }).click();

      const crossing = card(page, 'crosses-midnight').locator('.ny-step');
      await expect(crossing.nth(0).locator('.ny-day')).toHaveCount(0);
      await expect(crossing.nth(1).locator('.ny-day')).toHaveText(s.tomorrow);
      await expect(crossing.nth(2).locator('.ny-day')).toHaveText(s.tomorrow);
      await expect(card(page, 'leaves-after-midnight').locator('.ny-day')).toHaveText(Array(3).fill(s.tomorrow));
      for (const id of ['same-evening', 'arrives-two-days-later']) {
        await expect(card(page, id).locator('.ny-step')).toHaveCount(3);
        await expect(card(page, id).locator('.ny-day')).toHaveCount(0);
      }

      const day = crossing.nth(1).locator('.ny-day');
      const source = crossing.nth(1).locator('.ny-clock-source');
      await expect(day).toBeVisible();
      await expect(source).toBeVisible();
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme });
        expect(await page.evaluate(() => [innerWidth, document.documentElement.scrollWidth])).toEqual([390, 390]);
        const dayBox = (await day.boundingBox())!, sourceBox = (await source.boundingBox())!;
        expect(sourceBox.y).toBeGreaterThanOrEqual(dayBox.y + dayBox.height);
        const { violations } = await new AxeBuilder({ page }).include('.ny-card').withTags(['wcag2a', 'wcag2aa']).analyze();
        expect(violations).toEqual([]);
        await capture(page, `ny-overnight-${lang}-${colorScheme}`);
      }
    });
  });

  test(`${lang} at 390px shows every bus, independent live time labels and GPS on the v11 cards`, async ({ page }) => {
    await setup(page, lang);
    await page.goto(appRoute);
    await page.getByRole('button', { name: s.entry, exact: true }).click();
    await expect(page.getByRole('heading', { name: s.title })).toBeVisible();
    await expect(page.locator('.ny-card')).toHaveCount(ds.trips.length);
    await expect(card(page, 'fast').getByText(s.fastest, { exact: true })).toBeVisible();
    await expect(card(page, 'gps-live').getByText(s.source)).toBeVisible();
    const gps = card(page, 'gps-live').getByRole('button', { name: new RegExp(s.gps + '.*40 s') });
    await expect(gps).toBeVisible();
    await expect(card(page, 'gps-live').locator('.ny-clock-source')).toHaveCount(0);
    await expect(card(page, 'boarding-only').locator('.ny-source')).toHaveText(s.source);
    // Late at the stop with no time for the terminal: the arrival is the timetable's plus that lateness, and says it is an estimate.
    await expect(card(page, 'boarding-only').locator('.ny-step').nth(2).locator('.ny-clock-source')).toHaveText(s.estimated);
    await expect(card(page, 'boarding-only').getByRole('button', { name: new RegExp(s.gps) })).toHaveCount(0);
    await expect(card(page, 'boarding-only').getByText(s.scheduled, { exact: true })).toHaveCount(0);
    await expect(card(page, 'arrival-only').locator('.ny-source')).toHaveText(s.source);
    await expect(card(page, 'arrival-only').locator('.ny-step').nth(1).locator('.ny-clock-source')).toHaveText(s.qualifier);
    await expect(card(page, 'arrival-only').locator('.ny-step').nth(2).locator('.ny-clock-source')).toHaveCount(0);
    // GPS without predictions: the button shows, and both times say they are scheduled.
    await expect(card(page, 'scheduled-0').getByRole('button', { name: new RegExp(s.gps) })).toBeVisible();
    await expect(card(page, 'scheduled-0').locator('.ny-step').nth(1).locator('.ny-clock-source')).toHaveText(s.qualifier);
    await expect(card(page, 'scheduled-0').locator('.ny-step').nth(2).locator('.ny-clock-source')).toHaveText(s.qualifier);
    // A place from NJ Transit's second feed, which gives no time, says what its age counts from (Codex, #546).
    await expect(card(page, 'scheduled-0').locator('.ny-source')).toContainText(s.gps === 'Live GPS' ? 'second feed' : 'segunda fuente');
    await expect(card(page, 'early').locator('.ny-source')).toHaveCount(0);
    // A scheduled time carries no label (D113).
    await expect(card(page, 'early').getByText(s.scheduled, { exact: true })).toHaveCount(0);
    await expect(page.getByRole('link', { name: s.osm })).toHaveAttribute('href', 'https://www.openstreetmap.org/copyright');
    await expect(page.getByRole('link', { name: s.map })).toHaveAttribute('href', 'https://www.openstreetmap.org/fixthemap');
    await expect(page.getByText(s.foot, { exact: true })).toBeVisible();

    const sizes = await card(page, 'gps-live').evaluate(row => {
      const sign = row.querySelector('.ny-sign')!.getBoundingClientRect(), source = row.querySelector('.ny-source')!.getBoundingClientRect();
      const button = row.querySelector('.ny-gps')!.getBoundingClientRect();
      const drive = row.querySelector('.ny-drive')!;
      return { width: innerWidth, documentWidth: document.documentElement.scrollWidth, signRight: sign.right, gpsLeft: button.left,
        sourceTop: source.top, signBottom: Math.max(sign.bottom, button.bottom), driveHeight: drive.getBoundingClientRect().height,
        driveLine: parseFloat(getComputedStyle(drive).lineHeight), clipped: Array.from(row.querySelectorAll('.ny-sign, .ny-destination, .ny-drive, .ny-source'))
          .some(el => el.scrollWidth > el.clientWidth + 1) };
    });
    expect(sizes).toMatchObject({ width: 390, documentWidth: 390, clipped: false });
    expect(sizes.signRight).toBeLessThanOrEqual(sizes.gpsLeft);
    expect(sizes.sourceTop).toBeGreaterThanOrEqual(sizes.signBottom);
    expect(sizes.driveHeight).toBeLessThanOrEqual(sizes.driveLine + 1);
    await capture(page, `ny-${lang}`);
    await gps.focus();
    await page.keyboard.press('Enter');
    await expect(gps).toHaveAttribute('aria-expanded', 'true');
    await expect(card(page, 'gps-live').locator('.bus-check')).toBeVisible();
    await capture(page, `ny-${lang}-keyboard`);
    await page.keyboard.press('Enter');
    await expect(gps).toHaveAttribute('aria-expanded', 'false');

    await page.getByRole('checkbox', { name: '164', exact: true }).uncheck();
    await expect(card(page, 'fast')).toHaveCount(0);
    // Not the bus that is late at its stop: it was Fastest only while its arrival stayed at the timetable's time (Jan 1, 2027).
    await expect(card(page, 'boarding-only').getByText(s.fastest, { exact: true })).toHaveCount(0);
    await expect(card(page, 'gps-live').getByText(s.fastest, { exact: true })).toBeVisible();
    await page.getByRole('checkbox', { name: '164', exact: true }).check();
    if (lang === 'es') {
      await page.addStyleTag({ content: 'html { font-size: 130%; }' });
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
      await capture(page, 'ny-es-large');
    }
  });

  test(`${lang} handles GPS denial, dated saved Home routing and the privacy line`, async ({ page }) => {
    const requests = await setup(page, lang, { gpsDenied: true, home: true });
    await page.goto(appRoute);
    await page.getByRole('button', { name: s.entry, exact: true }).click();
    await expect(page.getByText(s.denied)).toBeVisible();
    await page.locator('.ny-now [role=status]').getByRole('button', { name: s.home, exact: true }).click();
    await expect(page.getByText(s.date)).toBeVisible();
    await expect(page.locator('.ny-card')).toHaveCount(ds.trips.length);
    await expect(card(page, 'early').locator('.ny-step').first().getByText(s.leaveHome)).toBeVisible();
    await capture(page, `ny-${lang}-leave-home`);
    expect(requests.roads).toBe(0);
    await page.locator('[data-tab=household]').click();
    await page.locator('button.tab-row', { hasText: lang === 'en' ? 'About & sources' : 'Acerca de Dale! y sus fuentes' }).click();
    await expect(page.getByText(s.privacy)).toBeVisible();
  });

  // Jeff's Mac took long to find him (Dec 28, 2026); a slow answer is not a switched-off location.
  test(`${lang} says the location is slow, not switched off, and offers another try`, async ({ page }) => {
    await setup(page, lang, { gpsSlow: true });
    await page.goto(appRoute);
    await page.getByRole('button', { name: s.entry, exact: true }).click();
    await expect(page.locator('.ny-now p.warn')).toHaveText(strings[lang].nyNow.gpsSlow);
    await expect(page.locator('.ny-now p.warn')).not.toContainText(s.deniedNoHome);
    await expect(page.getByRole('button', { name: strings[lang].nyNow.refresh, exact: true })).toBeVisible();
  });

  test(`${lang} with no location and no Home still offers the other buses from the saved stops`, async ({ page }) => {
    await setup(page, lang, { gpsDenied: true });
    await page.goto(appRoute);
    await page.getByRole('button', { name: s.entry, exact: true }).click();
    const warning = page.locator('.ny-now p.warn').filter({ has: page.getByRole('button', { name: s.other, exact: true }) });
    await expect(warning).toContainText(s.deniedNoHome);
    await expect(warning).not.toContainText(s.denied);
    await page.locator('.ny-now [role=status]').getByRole('button', { name: s.other, exact: true }).click();
    await expect(page.locator('.ny-now')).toHaveCount(0);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(s.other);
  });
}

test('Leave at and Arrive by keep the shortest Total highlighted away from the first card and reuse road times on filters and live ticks', async ({ page }) => {
  const requests = await setup(page);
  await page.clock.install({ time: NY_NOW });
  await page.goto(appRoute);
  await page.getByRole('button', { name: words.en.entry, exact: true }).click();
  await expect(card(page, 'gps-live').locator('.ny-gps')).toBeVisible();
  for (const [mode, time] of [[words.en.leave, '07:00'], [words.en.arrive, '08:40']]) {
    await page.getByRole('button', { name: mode!, exact: true }).click();
    await page.getByLabel(words.en.time, { exact: true }).fill(time!);
    await expect(card(page, 'fast').locator('[data-fastest=true]')).toBeVisible();
    await expect(page.locator('.ny-card').first()).toHaveAttribute('data-fastest', 'false');
  }
  const priorLive = requests.live;
  await page.clock.fastForward(31_000);
  await expect.poll(() => requests.live).toBeGreaterThan(priorLive);
  expect(requests.roads).toBe(1);
});

test('road outage falls back to Travel time unknown and labels an expired Home answer', async ({ page }) => {
  await setup(page, 'en', { failure: true, oldHome: true });
  await page.goto(appRoute);
  await page.getByRole('button', { name: words.en.entry, exact: true }).click();
  await expect(page.getByText(words.en.failed)).toBeVisible();
  await expect(card(page, 'early').getByText(words.en.unknown)).toBeVisible();
  await expect(card(page, 'early').getByText('18 min by bus', { exact: true })).toBeVisible();
  await expect(page.locator('.ny-fastest, .ny-drive')).toHaveCount(0);
  await capture(page, 'ny-en-outage');
  await page.getByRole('button', { name: words.en.home, exact: true }).click();
  await expect(page.getByText('Road times from Oct 1')).toBeVisible();
  await expect(page.getByText(words.en.failed)).toBeVisible();
  await expect(page.locator('.ny-fastest')).toHaveCount(1);
});

test('one tap saves the current fix as Home, with a complete copy local to the phone', async ({ page }) => {
  await setup(page);
  await page.goto(appRoute);
  await page.getByRole('button', { name: words.en.entry, exact: true }).click();
  await page.getByRole('button', { name: words.en.home, exact: true }).click();
  await page.getByRole('button', { name: words.en.save, exact: true }).click();
  await expect(page.locator('.ny-card')).toHaveCount(ds.trips.length);
  const values = await page.evaluate(([home, roads]) => [localStorage.getItem(home!), localStorage.getItem(roads!)], [NY_HOME_KEY, NY_ROADS_KEY]);
  expect(JSON.parse(values[0]!)).toEqual(NY_ORIGIN);
  expect(JSON.parse(values[1]!).answer.stops).toHaveLength(2);
});

test('a chosen time that passes says so instead of moving to tomorrow', async ({ page }) => {
  await setup(page);
  await page.clock.install({ time: NY_NOW });
  // No pinned ?now=, so Dale's clock follows the page clock.
  await page.goto('/ny-now-test/?live=1');
  await page.getByRole('button', { name: words.en.entry, exact: true }).click();
  await expect(page.locator('.ny-card')).toHaveCount(ds.trips.length);
  for (const mode of [words.en.leave, words.en.arrive]) {
    await page.getByRole('button', { name: mode, exact: true }).click();
    await page.getByLabel(words.en.time, { exact: true }).fill('07:01');
    await expect(page.getByText('That time has passed. Pick a new time.')).toHaveCount(0);
  }
  await page.clock.fastForward(120_000);
  await expect(page.getByText('That time has passed. Pick a new time.')).toBeVisible();
  await expect(page.locator('.ny-card')).toHaveCount(0);
  await page.getByLabel(words.en.time, { exact: true }).fill('08:40');
  await expect(page.getByText('That time has passed. Pick a new time.')).toHaveCount(0);
});

test('a phone that cannot save Home says Home is used only until Dale closes', async ({ page }) => {
  await page.addInitScript(key => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name: string, value: string) {
      if (name === key) throw new DOMException('full', 'QuotaExceededError');
      return set.call(this, name, value);
    };
  }, NY_HOME_KEY);
  await setup(page);
  await page.goto(appRoute);
  await page.getByRole('button', { name: words.en.entry, exact: true }).click();
  await page.getByRole('button', { name: words.en.home, exact: true }).click();
  await page.getByRole('button', { name: words.en.save, exact: true }).click();
  await expect(page.getByText('This phone did not save Home. It is used only until you close Dale!')).toBeVisible();
  await expect(page.locator('.ny-card')).toHaveCount(ds.trips.length);
});

test('an unset build flag keeps the existing Other ways entry', async ({ page }) => {
  const requests = await setup(page);
  await page.goto('/?live=1&now=2026-12-04T07:00');
  await expect(page.getByRole('button', { name: words.en.entry, exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Other buses there', exact: true }).click();
  await expect(page.getByRole('heading', { name: words.en.title })).toHaveCount(0);
  expect(requests.roads).toBe(0);
});

const nearStation = eastOf(NY_ORIGIN, 1_000);
const street = streetMap(eastOf(NY_ORIGIN, -200), 1_500);
const trains = railFixture(nearStation, eastOf(NY_ORIGIN, 60_000), NY_DATE, [
  { number: 'quick', calls: [[NEAR, 441], [PENN, 449]] },
  { number: 'feeder', calls: [[NEAR, 445], [SECAUCUS, 455]] },
  { number: 'onward', line: 'NEC', calls: [[SECAUCUS, 458], [PENN, 470]] },
]);
const trainWords = {
  en: { boards: 'Train leaves Near station', tight: 'Tight: 3 min to change trains at Secaucus', onward: 'Northeast Corridor leaves 7:38 am', penn: 'Arrives at New York Penn Station', total: 'Total time: 12 min / 8 min by train',
    outside: 'Trains are not shown: Dale!’s train timetable does not cover this day.', noDrive: 'Trains are not shown: no drive time to a station from here.' },
  es: { boards: 'El tren sale de la estación de Near', tight: 'Poco tiempo: 3 min para cambiar de tren en Secaucus', onward: 'Northeast Corridor sale a las 7:38 am', penn: 'Llega a New York Penn Station', total: 'Tiempo total: 12 min / 8 min en tren',
    outside: 'No se muestran trenes: el itinerario de trenes de Dale! no cubre este día.', noDrive: 'No se muestran trenes: no hay tiempo de manejo a una estación desde aquí.' },
};
test('a train leaves the list the moment its leave-by time passes, like a bus', async ({ page }) => {
  await page.clock.install({ time: nyAt(16.5) });
  await setup(page, 'en', { rail: trains, roads: street });
  // No pinned ?now=, so Dale's clock follows the page clock.
  await page.goto('/ny-now-test/?live=1');
  await page.getByRole('button', { name: words.en.entry, exact: true }).click();
  const train = page.locator('.ny-card').filter({ has: page.locator('.train-line') });
  await expect(train).toHaveCount(2);
  await expect(train.first()).toContainText(trainWords.en.boards);
  // The first train needs the rider to leave at 7:17:00; at 7:17:4x it is gone, with the minute still 7:17.
  await page.clock.fastForward(60_000);
  await expect(train).toHaveCount(1);
  await expect(train).toContainText(trainWords.en.onward);
});

test('two trips that share a first train stay two cards when the list changes', async ({ page }) => {
  await page.clock.install({ time: nyAt(16.5) });
  const later = trains.trips.find(train => train.trainNumber === 'onward')!;
  const rail = { ...trains, trips: [...trains.trips, { ...later, trainNumber: 'later',
    calls: later.calls.map(([at, arrives, departs, flags]) => [at, arrives + 5, departs + 5, flags] as const) }] };
  await setup(page, 'en', { rail, roads: street });
  await page.goto('/ny-now-test/?live=1');
  await page.getByRole('button', { name: words.en.entry, exact: true }).click();
  const train = page.locator('.ny-card').filter({ has: page.locator('.train-line') });
  await expect(train).toHaveCount(3);
  await page.clock.fastForward(60_000);
  await expect(train).toHaveCount(2);
  await expect(train.nth(0)).toContainText('leaves 7:38 am');
  await expect(train.nth(1)).toContainText('leaves 7:43 am');
});

test('Get me to New York uses the live boarding and Penn times in the total', async ({ page }) => {
  const rail = { ...trains, trips: trains.trips.map(train => train.trainNumber === 'quick' ? { ...train, trainNumber: '91' }
    : train.trainNumber === 'onward' ? { ...train, trainNumber: '92' } : train) };
  await setup(page, 'en', { rail, roads: street });
  await page.clock.setFixedTime(NY_NOW);
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const feedAt = NY_NOW - 70_000;
  const answer: LiveTrainReading = { v: 1, source: LIVE_TRAINS_SOURCE, receivedAt: NY_NOW, feedAt, state: 'live',
    trains: [{ n: '91', d: NY_DATE, s: [['near', 1_570, 240], ['penn', 2_225, 415]] },
      { n: '92', d: NY_DATE, s: [['upper', 2_470, 120]] }] };
  await page.route(NY_API + '/v1/trains', async route => {
    await wait;
    await route.fulfill({ json: answer, headers: cors });
  });
  try {
    await page.goto(appRoute);
    await page.getByRole('button', { name: words.en.entry, exact: true }).click();
    const card = page.locator('.ny-card').filter({ has: page.locator('.train-line') }).filter({ hasNot: page.locator('.train-change') });
    const steps = card.locator('.ny-step'), age = page.getByText('Live train times from NJ Transit, 1 min ago', { exact: true });
    await expect(card.locator('.ny-total')).toHaveText(trainWords.en.total);
    await expect(steps.nth(2).locator('time')).toHaveAttribute('datetime', '2026-12-04T12:29:00.000Z');
    await expect(age).toHaveCount(0);
    release();
    await expect(steps.nth(1)).toContainText('4 min late, 7:25 am');
    await expect(steps.first().locator('time')).toHaveAttribute('datetime', '2026-12-04T12:17:00.000Z');
    await expect(steps.nth(2).locator('time')).toHaveAttribute('datetime', '2026-12-04T12:35:55.000Z');
    // 7:17 to 7:35:55 is 18 minutes on the clocks above it.
    await expect(card.locator('.ny-total')).toHaveText('Total time: 18 min / 10 min by train');
    await expect(page.locator('.train-change')).toContainText('leaves 7:40 am, 2 min late');
    await expect(age).toHaveCount(1);
  } finally {
    release();
  }
});

test('Get me to New York leaves sooner for an early train and gives no arrival after a missed connection', async ({ page }) => {
  const rail = { ...trains, trips: trains.trips.map(train => train.trainNumber === 'quick' ? { ...train, trainNumber: '91' }
    : train.trainNumber === 'onward' ? { ...train, trainNumber: '92' } : train) };
  await setup(page, 'en', { rail, roads: street });
  await page.clock.setFixedTime(NY_NOW);
  // 7:18 instead of 7:21, in at 7:26; the second train leaves Secaucus at 7:36, a minute after the first gets there.
  await page.route(NY_API + '/v1/trains', route => route.fulfill({ headers: cors, json: { v: 1, source: LIVE_TRAINS_SOURCE, receivedAt: NY_NOW, feedAt: NY_NOW, state: 'live',
    trains: [{ n: '91', d: NY_DATE, s: [['near', 1_080, -180], ['penn', 1_560, -180]] },
      { n: '92', d: NY_DATE, s: [['upper', 2_160, -120]] }] } satisfies LiveTrainReading }));
  await page.goto(appRoute);
  await page.getByRole('button', { name: words.en.entry, exact: true }).click();
  const cards = page.locator('.ny-card').filter({ has: page.locator('.train-line') });
  const direct = cards.filter({ hasNot: page.locator('.train-change') }), change = cards.filter({ has: page.locator('.train-change') });
  await expect(direct.locator('.ny-step').nth(1)).toContainText('3 min early');
  await expect(direct.locator('.ny-step').nth(1).locator('time')).toHaveAttribute('datetime', '2026-12-04T12:18:00.000Z');
  await expect(direct.locator('.ny-step').first().locator('time')).toHaveAttribute('datetime', '2026-12-04T12:14:00.000Z');
  await expect(direct.locator('.ny-total')).toHaveText('Total time: 12 min / 8 min by train');
  await expect(change).toContainText('Connection may be missed');
  await expect(change).toContainText('Arrival time unknown');
  await expect(change.locator('.ny-total')).toHaveCount(0);
  await expect(change).not.toContainText(trainWords.en.penn);
});

for (const lang of ['en', 'es'] as const) {
  test(`Get me to New York marks a cancelled train or connection, and it is never the fastest (${lang})`, async ({ page }) => {
    const rail = { ...trains, trips: trains.trips.map((train, i) => ({ ...train, trainNumber: String(91 + i) })) };
    await setup(page, lang, { rail, roads: street });
    await page.clock.install({ time: NY_NOW });
    const cancelled = (n: string) => ({ n, d: NY_DATE, s: [], x: true as const });
    let off = [cancelled('91')];
    await page.route(NY_API + '/v1/trains', route => route.fulfill({ headers: cors, json: { v: 1, source: LIVE_TRAINS_SOURCE, receivedAt: NY_NOW, feedAt: NY_NOW, state: 'live', trains: off } satisfies LiveTrainReading }));
    await page.goto('/ny-now-test/?live=1');
    await page.getByRole('button', { name: words[lang].entry, exact: true }).click();
    const line = page.locator('.train-off'), cards = page.locator('article.ny-card').filter({ has: page.locator('.train-line') });
    await expect(line).toHaveText(lang === 'en' ? /^Pascack Valley Line Cancelled by NJ\sTransit: 7:21\sam train from Near$/ : /^Pascack Valley Line NJ\sTransit canceló el tren de las 7:21\sam desde Near$/);
    await expect(cards).toHaveCount(1);
    await expect(cards).toContainText(trainWords[lang].onward);
    await expect(page.locator('.ny-off .ny-fastest')).toHaveCount(0);
    await expect(page.getByText(lang === 'en' ? /^Live train times from NJ Transit, / : /^Horarios de tren en vivo de NJ Transit, /)).toHaveCount(1);
    await line.locator('xpath=ancestor::ol').screenshot({ path: `test-results/train-off-ny-${lang}.png` });
    off = [cancelled('93')];
    await page.clock.fastForward(31_000);
    await expect(line).toHaveText(lang === 'en' ? /^Northeast Corridor Connection cancelled by NJ\sTransit: 7:25\sam train from Near$/ : /^Northeast Corridor NJ\sTransit canceló la conexión del tren de las 7:25\sam desde Near$/);
    await expect(cards).toContainText(trainWords[lang].boards);
    off = [];
    await page.clock.fastForward(31_000);
    // A cancelled train that NJ Transit brings back is a train again.
    await expect(line).toHaveCount(0);
    await expect(cards).toHaveCount(2);
  });
}

test('Arrive by moves a train to the end as soon as it gets in too late, never first or fastest', async ({ page }) => {
  const rail = { ...trains, trips: trains.trips.filter(train => train.trainNumber === 'quick').map(train => ({ ...train, trainNumber: '91' })) };
  await setup(page, 'en', { rail, roads: street });
  await page.clock.install({ time: NY_NOW });
  const reading = (feedAt: number, near: number, penn: number): LiveTrainReading => ({ v: 1, source: LIVE_TRAINS_SOURCE, receivedAt: feedAt, feedAt, state: 'live',
    trains: [{ n: '91', d: NY_DATE, s: [['near', near, 600], ['penn', penn, null]] }] });
  let answer = reading(NY_NOW, 1_860, 3_000);
  await page.route(NY_API + '/v1/trains', route => route.fulfill({ headers: cors, json: answer }));
  // No pinned ?now=, so Dale's clock follows the page clock.
  await page.goto('/ny-now-test/?live=1');
  await page.getByRole('button', { name: words.en.entry, exact: true }).click();
  await page.getByRole('button', { name: words.en.arrive, exact: true }).click();
  const all = page.locator('.ny-card'), train = all.filter({ has: page.locator('.train-line') });
  await expect(train).toContainText('7:50 am');
  await page.clock.fastForward(60_000);
  // In at 7:50, it goes before the buses that get in sooner.
  await expect(all.last()).not.toContainText(trainWords.en.boards);
  answer = reading(NY_NOW + 60_000, 1_800, 4_140);
  await page.clock.fastForward(31_000);
  await expect(train).toContainText('8:10 am');
  await expect(all.last()).toContainText(trainWords.en.boards);
  await page.clock.fastForward(60_000);
  await expect(all.last()).toContainText(trainWords.en.boards);
  await expect(train.locator('.ny-fastest')).toHaveCount(0);
});

test('Arrive by keeps a train that is in time when three later ones run too late', async ({ page }) => {
  const rail = railFixture(nearStation, eastOf(NY_ORIGIN, 60_000), NY_DATE, [
    { number: '91', calls: [[NEAR, 435], [PENN, 455]] }, { number: '92', calls: [[NEAR, 445], [PENN, 465]] },
    { number: '93', calls: [[NEAR, 450], [PENN, 470]] }, { number: '94', calls: [[NEAR, 455], [PENN, 475]] },
  ]);
  await setup(page, 'en', { rail, roads: street });
  await page.clock.setFixedTime(NY_NOW);
  await page.route(NY_API + '/v1/trains', route => route.fulfill({ headers: cors, json: { v: 1, source: LIVE_TRAINS_SOURCE, receivedAt: NY_NOW, feedAt: NY_NOW, state: 'live',
    trains: [445, 450, 455].map((at, i) => ({ n: String(92 + i), d: NY_DATE, s: [['near', (at + 40) * 60 - 7 * 3_600, 2_400]] })) } satisfies LiveTrainReading }));
  await page.goto(appRoute);
  await page.getByRole('button', { name: words.en.entry, exact: true }).click();
  await page.getByRole('button', { name: words.en.arrive, exact: true }).click();
  const all = page.locator('.ny-card'), train = all.filter({ has: page.locator('.train-line') });
  await expect(train).toHaveCount(3);
  await expect(train.filter({ hasText: '40 min late' })).toHaveCount(2);
  await expect(train.first()).toContainText('7:35 am');
  await expect(all.last()).toContainText('40 min late');
});

test('Get me to New York lists the next train when the first three run early and are gone', async ({ page }) => {
  const rail = railFixture(nearStation, eastOf(NY_ORIGIN, 60_000), NY_DATE, [
    { number: '91', calls: [[NEAR, 429], [PENN, 440]] }, { number: '92', calls: [[NEAR, 430], [PENN, 441]] },
    { number: '93', calls: [[NEAR, 431], [PENN, 442]] }, { number: '94', calls: [[NEAR, 445], [PENN, 456]] },
  ]);
  await setup(page, 'en', { rail, roads: street });
  await page.clock.setFixedTime(NY_NOW);
  let early = false;
  await page.route(NY_API + '/v1/trains', async route => {
    await expect.poll(() => early).toBe(true);
    await route.fulfill({ headers: cors, json: { v: 1, source: LIVE_TRAINS_SOURCE, receivedAt: NY_NOW, feedAt: NY_NOW, state: 'live',
      trains: ['91', '92', '93'].map((n, i) => ({ n, d: NY_DATE, s: [['near', (9 + i) * 60 - 480, -480]] })) } satisfies LiveTrainReading });
  });
  await page.goto(appRoute);
  await page.getByRole('button', { name: words.en.entry, exact: true }).click();
  const train = page.locator('.ny-card').filter({ has: page.locator('.train-line') });
  await expect(train).toHaveCount(3);
  await expect(train.filter({ hasText: '7:36 am' })).toHaveCount(0);
  early = true;
  await expect(train).toHaveCount(1);
  await expect(train).toContainText('7:36 am');
});

for (const lang of ['en', 'es'] as const) {
  const s = words[lang], r = trainWords[lang];
  test(`${lang} puts trains among the buses by arrival, with the drive worked out on the phone`, async ({ page }) => {
    const requests = await setup(page, lang, { rail: trains, roads: street });
    await page.goto(appRoute);
    await page.getByRole('button', { name: s.entry, exact: true }).click();
    const all = page.locator('.ny-card'), train = all.filter({ has: page.locator('.train-line') });
    await expect(all).toHaveCount(ds.trips.length + 2);
    await expect(train).toHaveCount(2);
    await expect(page.locator('.ny-notes')).toContainText(lang === 'en' ? '(ODbL), Nov 30, 2026.' : '(ODbL), 30 nov 2026.');
    // 7:29 beats every bus; 7:50 comes after the 7:38 express and before the 8:00 bus.
    await expect(all.nth(0)).toContainText(r.boards);
    await expect(all.nth(3)).toContainText(r.tight);
    await expect(all.nth(3)).toContainText(r.onward);
    // The train to board is named first, then the one after the change.
    await expect(all.nth(3).locator('.train-line')).toHaveText(['Pascack Valley Line', 'Northeast Corridor']);
    await expect(train.nth(0).locator('.ny-step time').first()).toHaveAttribute('datetime', '2026-12-04T12:17:00.000Z');
    await expect(train.nth(0)).toContainText(r.penn);
    await expect(train.nth(0).locator('.ny-total')).toHaveText(r.total);
    await expect(train.nth(0).getByText(s.scheduled, { exact: true })).toHaveCount(0);
    await expect(train.nth(0).getByText(s.fastest, { exact: true })).toBeVisible();
    await expect(page.locator('.ny-fastest')).toHaveCount(1);
    // One request for the bus stops' road times, and none for a station.
    expect(requests.roads).toBe(1);

    for (const size of ['100%', '130%']) {
      await page.addStyleTag({ content: `html { font-size: ${size}; }` });
      expect(await page.evaluate(() => [innerWidth, document.documentElement.scrollWidth])).toEqual([390, 390]);
      const badge = await train.nth(0).locator('.train-line').evaluate(el => ({ lines: el.getClientRects().length, tall: el.getBoundingClientRect().height, line: parseFloat(getComputedStyle(el).lineHeight),
        inside: el.getBoundingClientRect().right <= el.parentElement!.getBoundingClientRect().right }));
      expect(badge.tall).toBeLessThan(badge.line * 2);
      expect(badge.inside).toBe(true);
      const { violations } = await new AxeBuilder({ page }).include('.ny-list').withTags(['wcag2a', 'wcag2aa']).analyze();
      expect(violations).toEqual([]);
      await capture(page, `ny-trains-${lang}-${size.slice(0, 3)}`);
    }
  });

  test(`${lang} says why there are no trains, and says nothing when the timetable did not load`, async ({ page }) => {
    await setup(page, lang, { rail: trains, roads: streetMap(eastOf(NY_ORIGIN, 3_000), 500) });
    await page.goto(appRoute);
    await page.getByRole('button', { name: s.entry, exact: true }).click();
    await expect(page.getByText(r.noDrive)).toBeVisible();
    await expect(page.locator('.ny-notes')).not.toContainText(/2026\)/);
    await expect(page.locator('.train-line')).toHaveCount(0);
    await page.context().unroute('**/data/roads.dat*');
    await page.context().route('**/data/roads.dat*', route => route.fulfill({ body: street, contentType: 'application/octet-stream' }));
    await page.goto(appRoute.replace('12-04', '12-05'));
    await page.getByRole('button', { name: s.entry, exact: true }).click();
    await expect(page.getByText(r.outside)).toBeVisible();
    await page.context().unroute('**/data/rail.json');
    await page.context().route('**/data/rail.json', route => route.fulfill({ status: 404 }));
    await page.goto(appRoute);
    await page.getByRole('button', { name: s.entry, exact: true }).click();
    await expect(page.locator('.ny-card')).toHaveCount(ds.trips.length);
    await expect(page.getByText(r.outside)).toHaveCount(0);
    await expect(page.getByText(r.noDrive)).toHaveCount(0);
  });
}

const pathRail = railFixture(nearStation, eastOf(NY_ORIGIN, 60_000), NY_DATE, [
  { number: '1107', calls: [[NEAR, 432], [HOBOKEN, 453]] },
]);

for (const live of [true, false]) test(`Get me to New York keeps a folded PATH choice with ${live ? 'live times' : 'the usual gap'}`, async ({ page }) => {
  await page.clock.install({ time: NY_NOW });
  await setup(page, 'en', { rail: pathRail, roads: street });
  const reading: LivePathReading = { v: 1, source: LIVE_PATH_SOURCE, state: 'live', receivedAt: NY_NOW, trains: [
    { station: 'HOB', direction: 'NY', target: '33S', viaHoboken: false, expectedAt: nyAt(42) / 1_000, at: NY_NOW / 1_000 },
  ] };
  await page.route(NY_API + '/v1/path', route => live
    ? route.fulfill({ json: reading, headers: cors }) : route.fulfill({ status: 503, headers: cors }));
  await page.goto('/ny-now-test/?live=1');
  const response = page.waitForResponse(NY_API + '/v1/path');
  await page.getByRole('button', { name: words.en.entry, exact: true }).click();
  const details = page.locator('.ny-list + details.path-trip'), summary = details.locator('summary');
  await expect(summary).toContainText('PATH: leave by 7:08 AM, at 33rd St about 8:08 AM');
  await expect(details).toHaveJSProperty('open', false);
  await expect(details.getByText('Train leaves Near station', { exact: false })).toBeHidden();
  await page.addStyleTag({ content: 'html { font-size: 160%; }' });
  expect((await summary.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await summary.press('Enter');
  await expect(details).toContainText('Train leaves Near station 7:12 AM');
  await expect(details).toContainText('arrives 7:33 AM at Hoboken station');
  await (await response).finished();
  await page.clock.fastForward(60_000);
  await expect(details).toHaveJSProperty('open', true);
  await expect(summary).toBeFocused();
  if (live) {
    await expect(summary).toContainText('33rd St about 7:59 AM');
    await expect(details).toContainText('8+ min to change, PATH to 33rd St at 7:42 AM, about 17 min ride, at 33rd St about 7:59 AM');
    await expect(details).toContainText(/PATH times from the Port Authority, \d+\smin ago/);
  } else {
    await expect(details).toContainText('8+ min to change, PATH to 33rd St about every 10 min, about 17 min ride, at 33rd St about 8:08 AM');
    await expect(details).toContainText('not live (from Dec 17 to 23, 2026).');
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

for (const early of ['train', 'PATH'] as const) test(`Arrive by shows the PATH choice only a live ${early} time can make`, async ({ page }) => {
  await page.clock.install({ time: NY_NOW });
  await setup(page, 'en', { rail: pathRail, roads: street });
  await page.route(NY_API + '/v1/path', route => route.fulfill({ headers: cors, json: { v: 1, source: LIVE_PATH_SOURCE, state: 'live', receivedAt: NY_NOW,
    trains: early === 'PATH' ? [{ station: 'HOB', direction: 'NY', target: '33S', viaHoboken: false, expectedAt: nyAt(42) / 1_000, at: NY_NOW / 1_000 }] : [] } satisfies LivePathReading }));
  await page.route(NY_API + '/v1/trains', route => route.fulfill({ headers: cors, json: { v: 1, source: LIVE_TRAINS_SOURCE, receivedAt: NY_NOW, feedAt: NY_NOW, state: 'live',
    trains: early === 'train' ? [{ n: '1107', d: NY_DATE, s: [['near', 720, 0], ['hoboken', 1_800, -180]] }] : [] } satisfies LiveTrainReading }));
  const answers = Promise.all(['/v1/path', '/v1/trains'].map(path => page.waitForResponse(NY_API + path)));
  await page.goto('/ny-now-test/?live=1');
  await page.getByRole('button', { name: words.en.entry, exact: true }).click();
  await page.getByRole('button', { name: words.en.arrive, exact: true }).click();
  await page.getByLabel(words.en.time, { exact: true }).fill('08:07');
  // By the timetable and the usual PATH gap this gets in at 8:08, a minute too late.
  await expect(page.locator('.ny-card').first()).toBeVisible();
  await Promise.all((await answers).map(response => response.finished()));
  await page.clock.fastForward(60_000);
  await expect(page.locator('details.path-trip summary')).toContainText(`at 33rd St about ${early === 'train' ? '8:05' : '7:59'} AM`);
});

test('Get me to New York in demo has no PATH line or rail requests', async ({ page }) => {
  await setup(page, 'en', { rail: pathRail, roads: street });
  const requests: string[] = [];
  page.on('request', request => {
    if (/\/v1\/(path|trains)$|\/data\/rail\.json$/.test(request.url())) requests.push(request.url());
  });
  await page.addInitScript(() => {
    localStorage.setItem('arriba.favorites.v1', JSON.stringify([
      { id: 'demo-ny', label: 'Demo commute', fromStopId: 'D1', toStopId: 'PABT', routeIds: ['R165'] },
    ]));
  });
  await page.goto('/ny-now-test/?demo=1&now=2026-12-04T07:00');
  await expect(page.locator('.demo-banner')).toBeVisible();
  await page.getByRole('button', { name: words.en.entry, exact: true }).click();
  await expect(page.getByRole('heading', { name: words.en.title })).toBeVisible();
  await expect(page.locator('.path-trip')).toHaveCount(0);
  expect(requests).toEqual([]);
});

for (const lang of ['en', 'es'] as const) test(`${lang} shows drives from the phone's road map while the server is still working out walks`, async ({ page }) => {
  const s = words[lang];
  await setup(page, lang, { roads: streetMap(NY_ORIGIN, 3_000) });
  let answer = () => {};
  const held = new Promise<void>(resolve => { answer = resolve; });
  await page.route(NY_API + '/v1/road-times', async route => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    await held;
    return route.fulfill({ json: { ...saved.answer, stops: [roadTime('stop-0', 9, 4_000, 6)] }, headers: cors });
  });
  await page.goto(appRoute);
  await page.getByRole('button', { name: s.entry, exact: true }).click();
  const drive = card(page, 'fast').locator('.ny-drive'), leave = card(page, 'fast').locator('.ny-step').first().locator('time');
  await expect(drive).toHaveText(/^0\.0\s\S+ · 🚗0\smin$/);
  const cards = await page.locator('.ny-list > li').evaluateAll(all => all.map(li => li.getAttribute('data-trip-instance')));
  const at = await leave.getAttribute('datetime');
  answer();
  await expect(drive).toHaveText(/🚗0\smin · 🚶6\smin$/);
  // The walk is added; the drive, the leave time and the order stay as they were.
  await expect(leave).toHaveAttribute('datetime', at!);
  expect(await page.locator('.ny-list > li').evaluateAll(all => all.map(li => li.getAttribute('data-trip-instance')))).toEqual(cards);
  await expect(page.getByText(s.failed)).toHaveCount(0);
  await expect(page.locator('.ny-notes')).toContainText(lang === 'en' ? 'Data © OpenStreetMap contributors (ODbL), Nov 30, 2026. Walking times by FOSSGIS.'
    : 'Datos © colaboradores de OpenStreetMap (ODbL), 30 nov 2026. Tiempos a pie de FOSSGIS.');
});

test('a stop only the server can drive to gets its live check at once', async ({ page }) => {
  // The test map has one street; stop-1 is moved too far from it to be reached.
  const schedule = { ...ds, stops: ds.stops.map(stop => stop.id === 'stop-1' ? { ...stop, lat: NY_ORIGIN.lat + 0.001 } : stop) };
  await setup(page, 'en', { schedule, roads: streetMap(NY_ORIGIN, 3_000) });
  let answer = () => {};
  const held = new Promise<void>(resolve => { answer = resolve; });
  await page.route(NY_API + '/v1/road-times', async route => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    await held;
    return route.fulfill({ json: saved.answer, headers: cors });
  });
  const checked = new Set<number>();
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname === '/v1/departures' && request.method() === 'GET') for (const q of JSON.parse(url.searchParams.get('q')!) as DepartureRequest[]) checked.add(q.stopIndex);
  });
  await page.goto(appRoute);
  await page.getByRole('button', { name: words.en.entry, exact: true }).click();
  await expect.poll(() => [...checked]).toEqual([0]);
  await expect(card(page, 'gps-live').getByText(words.en.source)).toBeVisible();
  answer();
  // Well before the next 30-second check.
  await expect.poll(() => [...checked].sort()).toEqual([0, 1]);
});

test('a server that cannot give walks leaves the drives on screen with no warning', async ({ page }) => {
  await setup(page, 'en', { roads: streetMap(NY_ORIGIN, 3_000), failure: true });
  const refused = page.waitForResponse(response => response.url() === NY_API + '/v1/road-times' && response.request().method() === 'POST');
  await page.goto(appRoute);
  await page.getByRole('button', { name: words.en.entry, exact: true }).click();
  // The refusal has reached the screen before the checks below, which the drives alone would already pass.
  await (await refused).finished();
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  await expect(card(page, 'fast').locator('.ny-drive')).toContainText('🚗');
  await expect(page.getByText(words.en.failed)).toHaveCount(0);
  await expect(page.getByText('Some nearby stops could not be checked')).toHaveCount(0);
});

const answerWalks = (page: Page) => page.route(NY_API + '/v1/road-times', route => route.request().method() === 'OPTIONS' ? route.fallback() : route.fulfill({ headers: cors,
  json: { ...saved.answer, stops: route.request().postDataJSON().stops.map((stop: { id: string }) => roadTime(stop.id)) } }));

for (const map of [true, false]) test(`${map ? 'finds the best of 100 nearby stops from the road map' : 'says some stops went unchecked without the road map'}`, async ({ page }) => {
  // The bus runs along the street away from the rider, slower than a car, so its last stop lets them leave latest.
  const schedule = nyDataset(100, [nyTrip('along', [...Array.from({ length: 100 }, (_, i) => 30 + i / 2), 100])]);
  schedule.stops.forEach((stop, i) => { if (!stop.terminal) Object.assign(stop, eastOf(NY_ORIGIN, i * 30)); });
  await setup(page, 'en', { schedule, ...(map && { roads: streetMap(NY_ORIGIN, 3_000) }) });
  await answerWalks(page);
  // The home screen asks for its own buses first; this waits for the screen's own first check.
  const asks = (url: string) => JSON.parse(new URL(url).searchParams.get('q') ?? '[]') as DepartureRequest[];
  const live = page.waitForRequest(request => request.url().startsWith(NY_API + '/v1/departures') && request.method() === 'GET' && asks(request.url()).length === 5);
  await page.goto(appRoute);
  await page.getByRole('button', { name: words.en.entry, exact: true }).click();
  await expect(card(page, 'along').getByText(`Example Avenue ${map ? 99 : 79}`)).toBeVisible();
  await expect(page.getByText('Some nearby stops could not be checked')).toHaveCount(map ? 0 : 1);
  expect(asks((await live).url()).map(q => q.stopIndex).sort((a, b) => b - a)).toEqual(map ? [99, 98, 97, 96, 95] : [79, 78, 77, 76, 75]);
});

test('checks the rest of a bus\'s stops at once when it has passed the best ones', async ({ page }) => {
  // This bus outruns a car, so its first stops let the rider leave latest; it has already passed the first 50.
  const schedule = nyDataset(100, [nyTrip('along', [...Array.from({ length: 100 }, (_, i) => 30 + i / 50), 100])]);
  schedule.stops.forEach((stop, i) => { if (!stop.terminal) Object.assign(stop, eastOf(NY_ORIGIN, i * 30)); });
  await setup(page, 'en', { schedule, roads: streetMap(NY_ORIGIN, 3_000) });
  await answerWalks(page);
  await page.route(NY_API + '/v1/departures*', route => {
    if (route.request().method() === 'OPTIONS') return route.fallback();
    const queries: DepartureRequest[] = JSON.parse(new URL(route.request().url()).searchParams.get('q')!);
    return route.fulfill({ headers: cors, json: nyPacket(schedule, queries, q => ({ updatedAt: nyAt(-2/3),
      departure: prediction(nyAt(q.stopIndex < 50 ? -1 : 40 + q.stopIndex / 50), q.stopIndex) })) });
  });
  await page.goto(appRoute);
  await page.getByRole('button', { name: words.en.entry, exact: true }).click();
  await expect(card(page, 'along').getByText(/Example Avenue [5-9]\d\b/)).toBeVisible();
  await expect(card(page, 'along').getByText(words.en.source)).toBeVisible();
});
