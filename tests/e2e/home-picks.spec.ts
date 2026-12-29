import { expect, test, type Page, type Route } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { pickDataset, PICK_HOME, PICK_NOW, pickStop, pickTrip } from '../helpers/homePicksFixture';
import { eastOf, NEAR, PENN, railFixture, streetMap } from '../helpers/railFixture';

const API = 'https://dale-live.test.workers.dev';
const ROADS = '**/data/roads.dat*';
const goodRoads = (route: Route) => route.fulfill({ body: streetMap(PICK_HOME, 3_200), contentType: 'application/octet-stream' });
test.use({ serviceWorkers: 'block' });

async function openRescue(page: Page, { lang = 'en', towardHome = true, doorstepLeaves = 1485, doorstepAt = 1524, across = false, oneBus = false, trains = false, serveRoads = goodRoads }:
  { lang?: 'en' | 'es'; towardHome?: boolean; doorstepLeaves?: number; doorstepAt?: number; across?: boolean; oneBus?: boolean; trains?: boolean; serveRoads?: (r: Route) => Promise<void> } = {}) {
  const ds = pickDataset();
  if (across) ds.stops.push({ ...pickStop('twin', 20, 'Oak St'), twin: 'home' });
  if (oneBus) pickTrip(ds, 'one-bus', ['start', 'close', 'home'], [1472, 1506, 1524]);
  else pickTrip(ds, 'close-bus', ['start', 'close'], [1472, 1506], { routeId: '166', headsign: 'Maple St' }, { estimated: [1] });
  if (!oneBus) pickTrip(ds, 'doorstep-bus', ['start', across ? 'twin' : 'home'], [doorstepLeaves, doorstepAt]);
  pickTrip(ds, 'city-bus', ['home', 'start'], [1475, 1520], { headsign: 'New York' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(({ lang, towardHome }) => {
    localStorage.setItem('arriba.favorites.v1.g2', JSON.stringify([{ id: 'home', label: 'Home', routeIds: [],
      fromStopId: towardHome ? 'start' : 'home', toStopId: towardHome ? 'home' : 'start' }]));
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang }));
  }, { lang, towardHome });
  await page.route(`${API}/**`, r => r.request().url() === `${API}/v1/schedule`
    ? r.fulfill({ json: ds, headers: { 'access-control-allow-origin': '*' } }) : r.abort('failed'));
  await page.route('**/data/{rail,walks}.json', r => r.fulfill({ status: 404 }));
  if (trains) {
    const near = eastOf(PICK_HOME, 1_000);
    await page.route('**/data/rail.json', r => r.fulfill({ json: { ...railFixture(near, eastOf(PICK_HOME, 3_000), '20261120',
      [{ number: 'night', calls: [[PENN, 45], [NEAR, 75]] }]), feedStart: '20261119', services: [{ id: 'day', dates: ['20261119', '20261120'] }] } }));
    await page.route('**/data/walks.json', r => r.fulfill({ json: { v: 1, source: '© OpenStreetMap contributors, ODbL 1.0', osmBase: '2026-11-19T10:00:00Z',
      feedVersion: 'picks01', maxM: 800, walks: { home: [] }, at: { home: [PICK_HOME.lat, PICK_HOME.lon] },
      stations: { maxM: 1610, at: { Near: [near.lat, near.lon] }, walks: { Near: ['home', 1_040] } } } }));
  }
  await page.context().route(ROADS, serveRoads);
  await page.goto(`/?now=${PICK_NOW}`);
  const chip = page.locator('.rescue-chip').first();
  await expect(chip).toBeVisible();
  await chip.click();
  return page.locator('.rescue');
}

test('the list and the doorstep pick never wait for the road map, and the close card opens its bus', async ({ page }) => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const requested = page.context().waitForEvent('request', r => r.url().includes('/data/roads.dat?'));
  const rescue = await openRescue(page, { serveRoads: async route => { await pending; await goodRoads(route); } });
  const cards = rescue.locator('.home-pick');
  try {
    await requested;
    await expect(rescue.locator('.rescue-list').first()).toContainText(/1:24\sAM at Oak St/);
    await expect(cards).toHaveCount(2);
    await expect(cards.first()).toContainText('Checking the drive…');
    await expect(cards.last()).toContainText(/Arrives\s1:24\sAM/);
  } finally {
    release();
  }
  await expect(cards).toHaveCount(2);
  await expect(cards.first().getByRole('heading', { name: 'Get me close' })).toBeVisible();
  await expect(rescue).not.toContainText('Checking the drive…');
  await expect(cards.first().locator('.route-badge')).toHaveText('166');
  await expect(cards.first()).toContainText(/Leaves\s12:32\sAM/);
  await expect(cards.first()).toContainText(/Off ~1:06\sAM, estimated · Maple St/);
  await expect(cards.first()).toContainText(/then a 6\smin car ride/);
  await expect(rescue).toContainText('timed without live traffic (© OpenStreetMap, Nov 30, 2026).');
  await expect(cards.first()).toContainText(/home about 1:12\sAM/);
  await expect(cards.last().getByRole('heading', { name: 'To my doorstep' })).toBeVisible();
  await expect(cards.last().locator('.route-badge')).toHaveText('165');
  await expect(cards.last()).toContainText(/Leaves\s12:45\sAM/);
  await expect(cards.last()).toContainText(/Arrives\s1:24\sAM/);
  await expect(rescue.locator('.rescue-list').first()).toContainText(/1:24\sAM at Oak St/);
  const { violations } = await new AxeBuilder({ page }).include('.home-picks').withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(violations).toEqual([]);
  const close = cards.first().getByRole('button', { name: /Get me close\s*166/ });
  expect((await close.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  await close.focus();
  await expect(close).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('.bus-check')).toBeVisible();
});

test('a doorstep bus as fast as the car option is the only pick', async ({ page }) => {
  const rescue = await openRescue(page, { doorstepAt: 1512 });
  await expect(rescue.locator('.home-pick')).toHaveCount(1);
  await expect(rescue.getByRole('heading', { name: 'To my doorstep' })).toBeVisible();
  await expect(rescue.getByRole('heading', { name: 'Get me close' })).toHaveCount(0);
});

test('close is the only pick when the doorstep bus is outside the search', async ({ page }) => {
  const rescue = await openRescue(page, { doorstepLeaves: 1750, doorstepAt: 1800 });
  await expect(rescue.locator('.home-pick')).toContainText(/then a 6\smin car ride.*home about 1:12\sAM/);
  await expect(rescue.getByRole('heading', { name: 'To my doorstep' })).toHaveCount(0);
  await expect(rescue).not.toContainText('No scheduled bus in Dale!’s data');
});

test('one card when both picks are the same bus (D88)', async ({ page }) => {
  const rescue = await openRescue(page, { oneBus: true });
  await expect(rescue.locator('.home-picks')).toContainText('min car ride');
  const card = rescue.locator('.home-pick');
  await expect(card).toContainText(/then a 6\smin car ride.*home about 1:12\sAM.*To my doorstep\s1:24\sAM/);
  await expect(card).toHaveCount(1);
  await expect(card.getByRole('heading', { name: 'Get me close' })).toBeVisible();
});

test('the map line gives the older date when a train walk and the car ride use two copies of the map', async ({ page }) => {
  const rescue = await openRescue(page, { trains: true });
  await expect(rescue.locator('.train-dep')).toHaveCount(1);
  await expect(rescue.locator('.home-pick').first()).toContainText(/6\smin car ride/);
  await expect(rescue).toContainText('(© OpenStreetMap, Nov 19, 2026).');
});

test('the doorstep card says when its bus stops across the street from home', async ({ page }) => {
  const rescue = await openRescue(page, { across: true });
  const doorstep = rescue.locator('.home-pick').last();
  await expect(doorstep.getByRole('heading', { name: 'To my doorstep' })).toBeVisible();
  await expect(doorstep).toContainText('across the street');
});

test('a trip into New York shows the normal list and never asks for the road map', async ({ page }) => {
  let requests = 0;
  const rescue = await openRescue(page, { towardHome: false, serveRoads: route => { requests++; return goodRoads(route); } });
  await expect(rescue.getByRole('heading', { name: 'Other buses there' })).toBeVisible();
  await expect(rescue.locator('.rescue-list').first()).toContainText(/12:35\sAM/);
  await expect(rescue.locator('.home-picks')).toHaveCount(0);
  expect(requests).toBe(0);
});

test('a failed road map leaves the doorstep pick and original list', async ({ page }) => {
  const rescue = await openRescue(page, { serveRoads: route => route.fulfill({ status: 404 }) });
  await expect(rescue.getByRole('heading', { name: 'To my doorstep' })).toBeVisible();
  await expect(rescue.locator('.home-pick')).toHaveCount(1);
  await expect(rescue.locator('.rescue-list').first()).toContainText('Oak St');
});

test('there is no pick box when the map fails and no doorstep bus is in the search', async ({ page }) => {
  const rescue = await openRescue(page, { doorstepLeaves: 1750, doorstepAt: 1800, serveRoads: route => route.fulfill({ status: 404 }) });
  await expect(rescue.locator('.rescue-list').first()).toBeAttached();
  await expect(rescue.locator('.home-picks')).toHaveCount(0);
});

test('Spanish picks keep the estimated time and local wording', async ({ page }) => {
  const rescue = await openRescue(page, { lang: 'es' });
  const cards = rescue.locator('.home-pick');
  await expect(cards).toHaveCount(2);
  await expect(cards.first().getByRole('heading', { name: 'Acércame' })).toBeVisible();
  await expect(cards.first()).toContainText(/Baja ~1:06\sa\.\sm\., estimada · Maple St/);
  await expect(cards.first()).toContainText(/luego 6\smin en auto/);
  await expect(cards.first()).toContainText(/en casa ~1:12\sa\.\sm\./);
  await expect(cards.last().getByRole('heading', { name: 'Hasta mi casa' })).toBeVisible();
});

test('the compact row stacks for enlarged text and small screens without horizontal overflow', async ({ page }) => {
  const rescue = await openRescue(page);
  const cards = rescue.locator('.home-pick');
  await expect(cards).toHaveCount(2);
  await expect(cards.first()).toContainText('min car ride');
  for (const [width, scale] of [[390, 100], [390, 130], [390, 200], [339, 100]] as const) {
    await page.setViewportSize({ width, height: 844 });
    await page.evaluate(value => { document.documentElement.style.fontSize = `${value}%`; }, scale);
    const [a, b] = await cards.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()));
    if (width === 390 && scale === 100) {
      expect(a.top).toBe(b.top);
      expect(a.right).toBeLessThan(b.left);
    } else {
      expect(a.bottom).toBeLessThan(b.top);
    }
    expect(await cards.evaluateAll(nodes => nodes.every(node => node.scrollWidth <= node.clientWidth))).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
});
