import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { dataset } from '../helpers/gates';
import { strings } from '../../src/ui/i18n';

// The project config uses Pixel 7. Keep its mobile/touch settings and use the requested width.
test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });

const API = 'https://dale-live.test.workers.dev';
const NOW = Date.UTC(2026, 11, 12, 22, 20);
const row = (header: string, time: string, status: string, gate: string, route = '165') => ({
  route, header, sched: `12/12/2026 ${time} PM`, status, gate,
});
const rows = [
  row('165 MONTCLAIR', '05:26:00', '05:40 PM', '309'),
  row('165 NOT IN WINDOW', '05:14:59', '', '101'),
  row('165 WESTWOOD', '05:15:00', 'All Aboard', '307'),
  row('165 HACKENSACK', '05:20:00', 'in 13 mins', 'EMPTY'),
  // NJ Transit writes gate and door as "311_2".
  row('165 RIDGEWOOD', '05:28:00', '05:28 PM', '311_2'),
  row('IRVINGTON S ORANGE VIA IVY HILL', '05:30:00', 'Awaiting update', '..', '107'),
  ...Array.from({ length: 41 }, (_, i) => row(
    i === 40 ? '107 NEWARK EXTRA' : '107 NEWARK', `${i < 30 ? '05' : '06'}:${String((30 + i) % 60).padStart(2, '0')}:00`, '', '306', '107',
  )),
];
const response = (ageSeconds: number, boardRows = rows) => ({
  v: 1, stop: 'PABT', source: 'NJ Transit DepartureVision (BUSDV2), Port Authority board',
  ageSeconds, savedAt: NOW - ageSeconds * 1000, boardRows: boardRows.length, truncated: false, rows: boardRows,
});
const headers = { 'access-control-allow-origin': '*' };

async function visibility(page: Page, value: 'visible' | 'hidden') {
  await page.evaluate(state => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
    document.dispatchEvent(new Event('visibilitychange'));
  }, value);
}

test('Port Authority departures in English and Spanish', async ({ page }) => {
  test.setTimeout(60_000);
  await page.clock.install({ time: NOW - 60_000 });
  await page.clock.pauseAt(NOW);
  await page.addInitScript(() => {
    const params = new URLSearchParams(location.search), lang = params.get('boardLang');
    // Save a commute toward New York with a confirmed return from Port Authority.
    localStorage.setItem('arriba.favorites.v1.g2', JSON.stringify(params.has('noSaved') ? [] : [{
      id: 'board-fixture', label: 'Commute', fromStopId: 'd', toStopId: 'p', routeIds: [],
      returnStops: { fromStopId: 'p', toStopId: 'd' },
    }]));
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang, skin: 'household', theme: 'light', tourSeen: true }));
  });
  const state: { calls: number; mode: 'fresh' | 'stale' | 'failed' | 'empty' | 'pending'; release?: () => void } = {
    calls: 0, mode: 'fresh',
  };
  await page.route(API + '/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/v1/schedule') return route.fulfill({ headers, json: dataset });
    if (path !== '/v1/pabt-gates') return route.abort('failed');
    state.calls++;
    if (state.mode === 'pending') {
      await new Promise<void>(resolve => { state.release = resolve; });
      // This response was superseded while the page was hidden.
      return route.fulfill({ headers, json: response(500) }).catch(() => {});
    }
    if (state.mode === 'failed') return route.fulfill({ headers, status: 503 });
    if (state.mode === 'empty') return route.fulfill({ headers, json: response(0, []) });
    return route.fulfill({ headers, json: response(state.mode === 'stale' ? 180 : 59) });
  });

  for (const lang of ['en', 'es'] as const) await test.step(lang, async () => {
    const t = strings[lang], b = t.pabtBoard;
    const expected = lang === 'en'
      ? { source: 'NJ Transit board · 1 min ago · may not be real time', delayed: 'Expected 5:40 PM', time: '5:15 PM', gate: 'Gate 307', boarding: 'Boarding now', in: 'Expected 5:32 PM', onTime: 'On time', unknown: 'Gate not posted' }
      : { source: 'Tablero de NJ Transit · hace 1 min · puede no ser en tiempo real', delayed: 'Se espera 5:40 p. m.', time: '5:15 p. m.', gate: 'Puerta 307', boarding: 'Abordando ahora', in: 'Se espera 5:32 p. m.', onTime: 'A tiempo', unknown: 'Puerta aún no publicada' };
    state.mode = 'fresh';
    await page.clock.setSystemTime(NOW);
    const before = state.calls;
    await page.goto(`/?live=1&now=2026-12-12T17:20&boardLang=${lang}`);
    const gatesTab = page.getByRole('button', { name: t.dash.tabs.gates, exact: true });
    await expect(gatesTab).toBeVisible();
    expect(state.calls).toBe(before);
    await gatesTab.click();
    const board = page.getByRole('region', { name: b.title, exact: true });
    const items = board.getByRole('listitem');
    const mine = board.getByRole('button', { name: b.mine, exact: true });
    const all = board.getByRole('button', { name: b.all, exact: true });
    const search = board.getByRole('searchbox', { name: b.search });
    const more = board.getByRole('button', { name: b.more });
    const guide = page.locator('details.pabt-guide');
    const summary = guide.locator('summary');
    await expect(items).toHaveCount(4);
    expect(state.calls).toBe(before + 1);
    await expect(mine).toHaveAttribute('aria-pressed', 'true');
    await expect(items.locator('.pabt-destination > strong:last-child')).toHaveText(['WESTWOOD', 'HACKENSACK', 'MONTCLAIR', 'RIDGEWOOD']);
    await expect(items.first().locator('time')).toHaveText(expected.time);
    await expect(items.first()).toContainText(expected.gate);
    await expect(items.nth(3).locator('.pabt-gate')).toHaveText(lang === 'en' ? 'Gate 311 Door 2' : 'Puerta 311 Acceso 2');
    await expect(board).not.toContainText('311_2');
    await expect(items.first().locator('.ontime-on-time')).toHaveText(expected.boarding);
    await expect(items.nth(1)).toContainText(expected.in);
    await expect(items.nth(1)).toContainText(expected.unknown);
    await expect(items.nth(2).locator('.ontime-late')).toHaveText(expected.delayed);
    await expect(items.nth(3).locator('.pabt-status')).toHaveText(expected.onTime);
    await expect(items.getByRole('button')).toHaveCount(0);
    await expect(guide.locator('.gg-card').first()).toBeHidden();
    await expect(summary).toHaveText(b.guide);
    await page.clock.runFor(1100);
    await expect(board.getByText(expected.source, { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: test.info().outputPath(`pabt-board-${lang}.png`), fullPage: true });

    // From the focused heading, all controls are reachable in reading order.
    await board.getByRole('heading').focus();
    await page.keyboard.press('Tab');
    await expect(mine).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(all).toBeFocused();
    await page.keyboard.press('Space');
    await expect(all).toHaveAttribute('aria-pressed', 'true');
    await expect(items).toHaveCount(40);
    const other = items.filter({ hasText: 'IRVINGTON S ORANGE VIA IVY HILL' });
    await expect(other).toContainText(lang === 'en' ? 'Awaiting update' : 'Esperando actualización');
    await expect(other).toContainText(expected.unknown);
    await page.keyboard.press('Tab');
    await expect(search).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(more).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(items).toHaveCount(46);
    await expect(items.last()).toContainText('NEWARK EXTRA');
    await expect(items.nth(40)).toBeFocused();
    await search.fill('107');
    await expect(items).toHaveCount(40);
    await expect(items.locator('.pabt-route').filter({ hasNotText: '107' })).toHaveCount(0);
    await search.fill('iRvInGtOn');
    await expect(items).toHaveCount(1);
    await expect(items.first()).toContainText('IRVINGTON S ORANGE');
    await mine.click();
    await expect(board.getByRole('status')).toHaveText(b.noMatches);
    await search.fill('');
    await expect(items).toHaveCount(4);

    await summary.press('Enter');
    await expect(guide.locator('.gg-card').first()).toBeVisible();
    await expect(guide.getByRole('button', { name: t.dash.gateGuide.walk })).toBeVisible();
    const zoom = await page.addStyleTag({ content: "html { font-size: 200%; } html, body, button, input { font-family: 'DejaVu Sans' !important; }" });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await zoom.evaluate(el => el.parentNode?.removeChild(el));
    await summary.press('Enter');
    await expect(guide.locator('.gg-card').first()).toBeHidden();
    // Accessibility scan runs in its own test below: axe needs real timers, and this test pauses the clock.

    state.mode = 'stale';
    await page.clock.runFor(28_900);
    await expect(board.locator('.pabt-source')).toHaveText(`${b.source(t.gateReceiptAge(180_000))} · ${t.gateLatencyNotice}`);
    await expect(board.locator('.pabt-warning')).toHaveCount(0);
    await page.clock.runFor(1000);
    await expect(board.locator('.pabt-warning')).toHaveText(b.stale(t.gateReceiptAge(181_000)));
    await expect(items).toHaveCount(4);

    state.mode = 'pending';
    await page.clock.runFor(29_000);
    await expect.poll(() => !!state.release).toBe(true);
    // The 12-second deadline gives up on the request and keeps the prior board.
    await page.clock.runFor(12_000);
    await expect(board.getByText(b.refreshFailed(t.gateReceiptAge(222_000)), { exact: true })).toBeVisible();
    state.release?.();
    delete state.release;
    // A fresh hung request, then hiding the tab cancels it in flight (Neon Dec12 d P3: test both paths).
    await page.clock.runFor(18_000);
    await expect.poll(() => !!state.release).toBe(true);
    await visibility(page, 'hidden');
    const hidden = state.calls;
    await page.clock.runFor(60_000);
    expect(state.calls).toBe(hidden);
    state.mode = 'failed';
    await visibility(page, 'visible');
    await expect(board.getByText(b.refreshFailed(t.gateReceiptAge(300_000)), { exact: true })).toBeVisible();
    expect(state.calls).toBe(hidden + 1);
    state.release?.();
    delete state.release;
    await expect(items).toHaveCount(4);

    state.mode = 'empty';
    await page.clock.runFor(30_000);
    await expect.poll(() => state.calls).toBe(hidden + 2);
    await expect(board.getByText(b.refreshFailed(t.gateReceiptAge(330_000)), { exact: true })).toBeVisible();
    await expect(items).toHaveCount(4);
    await page.getByRole('button', { name: t.dash.tabs.household, exact: true }).click();
    const away = state.calls;
    await page.clock.runFor(31_000);
    expect(state.calls).toBe(away);
  });

  state.mode = 'fresh';
  await page.goto('/?live=1&now=2026-12-12T17:20&boardLang=en&noSaved');
  await page.getByRole('button', { name: strings.en.dash.tabs.gates, exact: true }).click();
  const b = strings.en.pabtBoard;
  const board = page.getByRole('region', { name: b.title, exact: true });
  await expect(board.getByRole('listitem')).toHaveCount(40);
  await expect(board.getByRole('button', { name: b.all, exact: true })).toHaveAttribute('aria-pressed', 'true');
  await board.getByRole('button', { name: b.mine, exact: true }).click();
  await expect(board.getByRole('status')).toHaveText(b.noSavedRoutes);
});

test('the board and its guide pass the accessibility scan', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('arriba.favorites.v1.g2', JSON.stringify([{ id: 'board-fixture', label: 'Commute', fromStopId: 'd', toStopId: 'p', routeIds: [], returnStops: { fromStopId: 'p', toStopId: 'd' } }]));
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang: 'en', skin: 'household', theme: 'light', tourSeen: true }));
  });
  await page.route(API + '/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/v1/schedule') return route.fulfill({ headers, json: dataset });
    if (path === '/v1/pabt-gates') return route.fulfill({ headers, json: response(30) });
    return route.abort('failed');
  });
  await page.goto('/?now=2026-12-12T17:20');
  await page.getByRole('navigation', { name: strings.en.dash.tabs.label }).getByRole('button', { name: strings.en.dash.tabs.gates, exact: true }).click();
  await expect(page.locator('.pabt-rows > li').first()).toBeVisible();
  await page.locator('.pabt-guide > summary').click();
  await expect(page.locator('.pabt-guide .gg-card').first()).toBeVisible();
  const { violations } = await new AxeBuilder({ page }).include('.pabt-board').include('.pabt-guide')
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(violations.map(v => `${v.id}: ${v.nodes.map(n => n.target.join(' ')).join(' | ')}`)).toEqual([]);
});
