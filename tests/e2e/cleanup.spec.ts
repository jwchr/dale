import { createHash } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { LIVE_SOURCE } from '../../src/domain/liveBus';
import type { DepartureBatch, DepartureRequest } from '../../src/domain/liveDepartures';
import { STOP_CITY_SOURCE } from '../../src/domain/stopInfo';
import { strings, type Lang } from '../../src/ui/i18n';
import { dataStrings } from '../../src/ui/dataStrings';
import { stormStrings } from '../../src/ui/stormStrings';
import { expressDataset } from '../helpers/express';
import { liveDataset } from '../helpers/liveBus';
import { useOpenTrip } from './trip-open';

useOpenTrip();

// The Playwright config supplies Pixel 7 touch and UA. Use the requested 390 CSS-pixel width.
test.use({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce', serviceWorkers: 'block' });

const API = 'https://dale-live.test.workers.dev';
const PIN = '/?live=1&now=2026-11-04T07:25';
const NOW = Date.parse('2026-11-04T07:25:00-05:00');
const favorite = { id: 'cleanup-test', label: 'Fictional commute', fromStopId: '2', toStopId: '3', routeIds: [] };
const boardRow = '[data-trip-instance="T1@20261104"]';
const settings = (lang: Lang) => ({ lang, skin: 'household', theme: 'light', count: 3 });
const tab = (page: Page, name: string) => page.getByRole('navigation').getByRole('button', { name, exact: true });

async function setupLive(page: Page, lang: Lang) {
  const ds = structuredClone(liveDataset);
  ds.meta.stopCities = { source: 'NJ Transit GIS Department', url: STOP_CITY_SOURCE, retrievedAt: '2026-11-03T12:00:00Z', state: 'verified' };
  const trip = ds.trips.find(t => t.id === 'T1')!;
  for (const [id, offset] of [['T5', 600], ['T6', 1200]] as const) {
    ds.trips.push({ ...trip, id, times: trip.times.map(at => at + offset), arrivals: trip.arrivals?.map(at => at === null ? null : at + offset) });
  }
  await page.addInitScript(({ favorite, preferences }) => {
    localStorage.setItem('arriba.favorites.v1.g2', JSON.stringify([favorite]));
    localStorage.setItem('arriba.settings.v1', JSON.stringify(preferences));
  }, { favorite, preferences: settings(lang) });
  const unexpected: string[] = [];
  await page.route(API + '/**', async route => {
    const url = new URL(route.request().url());
    const headers = { 'access-control-allow-origin': '*' };
    if (url.pathname === '/v1/schedule') return route.fulfill({ json: ds, headers });
    if (url.pathname === '/v1/schedule-version') return route.fulfill({
      json: { v: 1, version: createHash('sha256').update(JSON.stringify(ds)).digest('hex') }, headers,
    });
    if (url.pathname === '/v1/departures') {
      const queries = JSON.parse(url.searchParams.get('q')!) as DepartureRequest[];
      const body: DepartureBatch = {
        v: 1, source: LIVE_SOURCE, feedVersion: ds.meta.feedVersion, receivedAt: NOW,
        vehicles: { state: 'ok', timestamp: NOW - 15_000 }, updates: { state: 'ok', timestamp: NOW - 10_000 },
        items: queries.map(query => {
          if (query.serviceDate !== '20261104' || !['T1', 'T5'].includes(query.tripId)) return { query };
          const first = query.tripId === 'T1';
          const observedAt = NOW - (first ? 20_000 : 67_000);
          return { query, updatedAt: observedAt,
            departure: { stopIndex: query.stopIndex, kind: 'departure', at: NOW + (first ? 10_000 : 360_000), observedAt } };
        }),
      };
      return route.fulfill({ json: body, headers });
    }
    if (!['/v2/schedule', '/v1/earlier-buses', '/v1/arrival-confidence', '/v1/geometry', '/v1/buses', '/v1/latest'].includes(url.pathname)) unexpected.push(url.pathname);
    return route.fulfill({ status: 404, headers });
  });
  return { ds, trip, unexpected };
}

async function screenshot(page: Page, lang: Lang, phase: 'before' | 'after', screen: string) {
  await page.evaluate(() => scrollTo(0, 0));
  await expect(page.locator('.dale-splash')).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath(`${phase}-${screen}-${lang}-390.png`), fullPage: true, animations: 'disabled' });
  if (phase === 'after') {
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: test.info().outputPath(`${phase}-${screen}-${lang}-390-large.png`), fullPage: true, animations: 'disabled' });
    await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
  }
}

for (const lang of ['en', 'es'] as const) {
  test(`cleanup keeps arrivals, navigation and moved sections usable (${lang})`, async ({ page }) => {
    test.slow();
    const t = strings[lang], tabs = t.dash.tabs;
    const { ds, unexpected } = await setupLive(page, lang);
    const beforeUrl = process.env.DALE_CLEANUP_BEFORE_URL;
    if (beforeUrl) {
      await page.goto(new URL(PIN, beforeUrl).href);
      await expect(page.locator(`.dash-arrivals ${boardRow}`)).toHaveAttribute('data-arrival-kind', 'live');
      await screenshot(page, lang, 'before', 'dashboard');
      await page.locator('details.live-mode > summary').click();
      // The old version split About content between the Dashboard disclosure, footer and Household.
      await screenshot(page, lang, 'before', 'about');
      await tab(page, tabs.routes).click();
      await expect(page.locator('.routes-stop')).toBeVisible();
      await screenshot(page, lang, 'before', 'routes');
      await tab(page, tabs.household).click();
      await expect(page.getByRole('heading', { name: t.about })).toBeVisible();
      await screenshot(page, lang, 'before', 'household');
    }

    await page.goto(PIN);
    const arrivals = page.locator('.dash-arrivals');
    const map = page.locator('.dash-connection');
    const footer = page.locator('footer.foot');
    const openAbout = footer.getByRole('button', { name: t.aboutSources, exact: true });
    const back = page.getByRole('button', { name: t.back, exact: true });
    const change = t.commuteChanges.briefing;
    const liveFrom = lang === 'en' ? 'Live from NJ Transit' : 'En vivo de NJ Transit';
    const liveAge = lang === 'en' ? 'updated 1 min ago' : 'actualizado hace 1 min';
    await expect(arrivals.locator('.status-pill .status-word')).toHaveText(liveFrom);
    await expect(arrivals.locator('.status-pill .status-age')).toHaveText(liveAge);
    // The pill shares the title's row (Jeff, Dec 26), and so does the location mark with the stop's name.
    const box = async (part: string) => (await page.locator(part).boundingBox())!;
    const [title, pill, stop, locate] = [await box('.dash-arrivals .dash-title'), await box('.dash-arrivals .status-pill'), await box('.dash-from'), await box('.dash-locate')];
    if (lang === 'en') { // The longer Spanish title and pill may take two rows.
      expect(pill.y).toBeLessThan(title.y + title.height);
      expect(pill.x).toBeGreaterThanOrEqual(title.x + title.width);
    }
    expect(locate.y).toBeLessThan(stop.y + stop.height);
    expect(locate.width).toBeGreaterThanOrEqual(44);
    expect(locate.height).toBeGreaterThanOrEqual(44);
    await expect(arrivals.locator('.dash-arrival-source')).toHaveCount(0);
    await expect(arrivals.locator('.dep-source:not(.sr-only)')).toHaveCount(0);
    await expect(arrivals.locator('.dep-source.sr-only')).toHaveText([t.live.rows.sourceAge(20), t.live.rows.sourceAge(67)]);
    await expect(arrivals.locator('.dep-reason')).toContainText([t.live.rows.reasons['no-prediction']]);
    await expect(page.locator('.guidance-banner, .tour-guide, .commute-changes')).toHaveCount(0);
    await expect(page.getByRole('button', { name: change.heading, exact: true })).toHaveCount(0);
    const edit = page.locator('.dash-trip').getByRole('button', { name: t.edit, exact: true });
    await edit.click();
    await expect(page.locator('.dash-trip input')).toHaveValue(favorite.label);
    await page.locator('.dash-trip').getByRole('button', { name: t.done, exact: true }).click();

    const openMap = map.getByRole('button', { name: t.dash.openMap, exact: true });
    await expect(map.locator('.map-actions button')).toHaveCount(1);
    await expect(openMap).toHaveAttribute('aria-expanded', 'false');
    await expect(map.getByText(t.dash.showMePrivacy)).toHaveCount(0);
    await openMap.click();
    await expect(map.getByRole('button', { name: t.dash.showMe, exact: true })).toHaveAccessibleDescription(t.dash.showMePrivacy);
    await expect(map.getByText(t.dash.showMePrivacy)).toBeVisible();
    await map.getByRole('button', { name: t.progress.hideMap, exact: true }).click();
    await screenshot(page, lang, 'after', 'dashboard');

    await expect(footer).toHaveText(`${t.footerData} ${t.aboutSources} › ${stormStrings[lang].title} › ${t.stats.title} › ${dataStrings[lang].title} ›`);
    await openAbout.click();
    const about = page.locator('.about-sources');
    await expect(about.getByRole('heading', { level: 1 })).toHaveText(t.aboutSources);
    await expect(about.getByRole('heading', { level: 1 })).toBeFocused();
    await expect(about.getByRole('heading', { level: 2 })).toHaveText([t.selection.about, t.dataSource, t.history.settingsTitle, t.about]);
    for (const text of [t.notAffiliated, t.dataObtained, t.notRealTime, t.live.intro, t.live.privacy, t.live.limits, t.live.source, t.selection.citySource, ds.meta.feedVersion]) {
      await expect(about).toContainText(text);
    }
    await expect(about.locator('.version-line')).toContainText('Dale! ');
    await expect(about.getByRole('link', { name: t.licenses })).toHaveAttribute('href', /licenses\.txt$/);
    await expect(about.getByRole('button', { name: t.seeRecorded, exact: true })).toBeVisible();
    // Stats has one way in: the link at the foot of the main page.
    await expect(about.getByRole('button', { name: t.stats.title, exact: true })).toHaveCount(0);
    await screenshot(page, lang, 'after', 'about');
    await back.click();
    await expect(arrivals).toBeVisible();

    await tab(page, tabs.routes).click();
    const routes = page.locator('.routes-stop'), late = routes.locator(boardRow);
    await expect(late.locator('.boarding-clock .badge-live')).toHaveText(t.dash.live);
    await expect(late.locator('.ontime-late')).toHaveText(t.onTime.late(5));
    await expect(late.locator('.dep-tile-text')).toHaveText(t.onTime.late(5));
    await expect(late.locator('.dep-tile')).not.toHaveAttribute('data-now', 'true');
    await expect(routes.locator('[data-trip-instance="T6@20261104"] .destination-clock')).not.toContainText(t.dash.scheduled);
    await expect(page.locator('.dash-connection, .guidance-banner')).toHaveCount(0);
    // One source line for the list, none repeated under each bus (design check, D105).
    await expect(page.locator('.routes-stop .dash-arrival-source')).toHaveCount(1);
    await expect(page.locator('.routes-stop .dep-source:not(.sr-only)')).toHaveCount(0);
    await screenshot(page, lang, 'after', 'routes');

    await tab(page, tabs.household).click();
    const firstRide = page.getByRole('region', { name: t.dash.firstRide, exact: true });
    await expect(firstRide.getByRole('button', { name: t.guideOpen, exact: true })).toBeVisible();
    await expect(page.locator('.guidance-banner')).toHaveCount(0);
    await expect(firstRide.locator('.tour-guide')).toBeVisible();
    await expect(page.getByRole('heading', { name: t.dataSource, exact: true })).toHaveCount(0);
    await screenshot(page, lang, 'after', 'household');
    await page.locator('main').getByRole('button', { name: t.aboutSources, exact: true }).click();
    await expect(about).toBeVisible();
    await back.click();
    await expect(firstRide).toBeVisible();

    await tab(page, tabs.schedules).click();
    const schedules = page.getByRole('region', { name: change.heading, exact: true });
    await expect(schedules.getByRole('combobox', { name: change.date })).toBeVisible();
    await expect(schedules).toContainText(change.alerts);
    await expect(schedules.getByRole('link', { name: change.checkOfficial })).toHaveAttribute('href', 'https://www.njtransit.com/travel-alerts-to');
    expect(unexpected).toEqual([]);
  });

  test(`the express cue uses tomorrow and weekday labels (${lang})`, async ({ page }) => {
    const ds = expressDataset();
    const express = ds.trips.find(t => t.id === 'express')!;
    express.serviceId = 'EXP';
    ds.calendars.EXP = { days: [true, true, true, true, true, true, true], start: '20261105', end: '20261105', added: [], removed: [] };
    await page.addInitScript(preferences => {
      localStorage.setItem('arriba.settings.v1', JSON.stringify(preferences));
      localStorage.setItem('arriba.favorites.v1', JSON.stringify([{ id: 'test-express', label: 'Fictional trip', fromStopId: 'D1', toStopId: 'PABT', routeIds: [] }]));
    }, settings(lang));
    await page.route('**/data/corridor.json', route => route.fulfill({ json: ds }));
    const cue = page.getByTestId('next-express');
    await page.goto('/?printed=1&now=2026-11-04T07:00');
    await expect(cue).toContainText(lang === 'en' ? 'Tomorrow 7:40 AM' : 'Mañana 7:40 a. m.');
    await expect(cue).not.toContainText(/\d+ min/);
    ds.calendars.EXP.start = ds.calendars.EXP.end = '20261106';
    await page.reload();
    await expect(cue).toContainText(lang === 'en' ? 'Fri, Nov 6, 7:40 AM' : 'vie, 6 nov, 7:40 a. m.');
    await expect(cue).not.toContainText(/\d+ min/);
  });
}

test('Dashboard links to Schedules for a real upcoming change and removes the link after dismissal', async ({ page }) => {
  const { ds, trip } = await setupLive(page, 'en');
  await page.goto(PIN);
  const baselineVersion = () => page.evaluate(async api => {
    const saved = await (await caches.open('dale-commute-changes-v1')).match(api + '/v1/local-commute-changes');
    return (await saved?.json())?.baseline.meta.feedVersion;
  }, API);
  await expect.poll(baselineVersion).toBe(ds.meta.feedVersion);
  ds.meta.feedVersion = 'cleanup-fixture-v2';
  ds.meta.builtAt = '2026-11-04T11:00:00Z';
  trip.times = trip.times.map(at => at + 180);
  trip.arrivals = trip.arrivals?.map(at => at === null ? at : at + 180);
  await page.reload();

  const change = strings.en.commuteChanges;
  const open = page.getByRole('button', { name: change.briefing.heading, exact: true });
  await expect(open).toBeVisible();
  await expect(page.getByRole('combobox', { name: change.briefing.date })).toHaveCount(0);
  await open.click();
  const notice = page.locator('.commute-change');
  await expect(notice).toHaveCount(1);
  await notice.getByRole('button', { name: change.dismissNamed(favorite.label), exact: true }).click();
  await expect(notice).toHaveCount(0);
  await tab(page, strings.en.dash.tabs.dashboard).click();
  await expect(open).toHaveCount(0);
});
