import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page, type Request } from '@playwright/test';
import { GATE_MAX_AGE_MS } from '../../src/domain/gate';
import { strings, type Lang } from '../../src/ui/i18n';
import { dataset, NOW } from '../helpers/gates';

const API = 'https://dale-live.test.workers.dev';
const pollMs = 31_000;
const gate = (number = '212', fields: { door?: string; tripInstanceId?: string; boardingIndex?: number; ageMs?: number } = {}) => ({
  tripInstanceId: 't@20261126', boardingIndex: 0, gate: number, source: 'njt-departurevision', ageMs: 0, ...fields,
});
const gate212 = gate('212', { door: '1' });
type GateReply = ReturnType<typeof gate>[] | 'failure' | 'unavailable';
const followedGate = (page: Page) => page.locator('.bus-lock .followed-gate');
const banner = (page: Page) => page.locator('.gate-alert-banner');
const buzzes = (page: Page) => page.evaluate(() => Number(document.documentElement.dataset.testBuzzes ?? '0'));

test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });

async function setup(page: Page, lang: Lang = 'en', initial: GateReply = [], theme = 'light') {
  let reply = initial, calls = 0, routeState = 'ready', checkedAgoMs = 0;
  const schedule = structuredClone(dataset);
  const trip = schedule.trips[0]!;
  schedule.trips.push({ ...trip, id: 'other', times: trip.times.map(time => time + 3600) });
  await page.clock.install({ time: NOW });
  await page.addInitScript(({ lang, theme }) => {
    localStorage.setItem('arriba.favorites.v1.g2', JSON.stringify([{ id: 'gate-fixture', label: 'Commute', fromStopId: 'p', toStopId: 'd', routeIds: ['r'] }]));
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang, theme, count: 3 }));
    Object.defineProperty(navigator, 'vibrate', { value: (pattern: number[]) => {
      const data = document.documentElement.dataset;
      data.testBuzzes = String(Number(data.testBuzzes ?? '0') + 1);
      data.testVibration = JSON.stringify(pattern);
      return true;
    } });
  }, { lang, theme });
  await page.route(API + '/**', async route => {
    const headers = { 'access-control-allow-origin': '*' };
    switch (new URL(route.request().url()).pathname) {
      case '/v1/schedule': return route.fulfill({ json: schedule, headers });
      case '/v1/gates':
        calls++;
        if (reply === 'failure') return route.abort('failed');
        return route.fulfill({ headers, json: reply === 'unavailable' ? { v: 1, available: false }
          : { v: 1, schemaVersion: 1, feedVersion: schedule.meta.feedVersion, generatedAt: NOW, routes: [{ route: '165', state: routeState, lastSuccessAt: NOW - checkedAgoMs }], postings: reply } });
      default: return route.abort('failed');
    }
  });
  const isGateRequest = (request: Request) => request.url() === API + '/v1/gates';
  const gateReplySettled = (answer: GateReply) => answer === 'failure'
    ? page.waitForEvent('requestfailed', isGateRequest) : page.waitForEvent('requestfinished', isGateRequest);
  const first = gateReplySettled(initial);
  await page.goto('/?live=1&now=2026-11-26T07:00');
  await expect(page.locator('.dep').first()).toBeVisible();
  await first;
  return {
    calls: () => calls,
    reply: (next: GateReply) => { reply = next; },
    route: (state: 'ready' | 'unavailable' | 'quota-paused' | 'stale') => { routeState = state; },
    checkedAgo: (ms: number) => { checkedAgoMs = ms; },
    async poll(next: GateReply) {
      reply = next;
      const before = calls;
      const settled = gateReplySettled(next);
      // Advance to the poll without consuming the new request's 8-second timeout.
      await page.clock.fastForward(pollMs);
      await settled;
      expect(calls).toBe(before + 1);
    },
  };
}

async function follow(page: Page, lang: Lang = 'en') {
  await page.locator('.dep').first().click();
  await page.getByRole('button', { name: strings[lang].lockBus, exact: true }).click();
  await expect(followedGate(page)).toBeVisible();
}

const localized = {
  en: {
    posted: 'Gate 212, door 1 is posted for your 165 bus at 7:15 AM.',
    changed: 'Your 165 bus at 7:15 AM moved to gate 214. It was gate 212, door 1.',
    changedFrom: 'Changed from gate 212, door 1',
  },
  es: {
    posted: 'Para tu autobús 165 de las 7:15 a. m. se anunció la puerta 212, acceso 1.',
    changed: 'Tu autobús 165 de las 7:15 a. m. cambió a la puerta 214. Antes salía de la puerta 212, acceso 1.',
    changedFrom: 'Antes salía de la puerta 212, acceso 1',
  },
};

for (const lang of ['en', 'es'] as const) {
  test(`a new gate alerts once and OK dismisses it (${lang})`, async ({ page }) => {
    const state = await setup(page, lang), t = strings[lang];
    await follow(page, lang);
    await expect(followedGate(page)).toHaveText(t.gateWatch.none);
    const unlock = page.getByRole('button', { name: t.unlockBus, exact: true });
    await unlock.focus();
    await state.poll([gate212]);
    await expect(banner(page).getByRole('alert')).toHaveText(localized[lang].posted);
    await expect(followedGate(page).locator('.gate-big')).toHaveText(t.gatePosted('212', '1'));
    await expect(unlock).toBeFocused();
    expect(await page.locator('html').getAttribute('data-test-vibration')).toBe('[200,100,200]');
    expect(await buzzes(page)).toBe(1);
    await state.poll([gate212]);
    expect(await buzzes(page)).toBe(1);
    await banner(page).getByRole('button', { name: 'OK' }).click();
    await expect(banner(page)).toHaveCount(0);
    await state.poll([gate212]);
    await expect(banner(page)).toHaveCount(0);
    expect(await buzzes(page)).toBe(1);
  });

  test(`a changed gate names both gates and warns about the printed schedule (${lang})`, async ({ page }, info) => {
    const state = await setup(page, lang, [gate212], lang === 'es' ? 'dark' : 'light'), t = strings[lang];
    await expect(page.locator('.dep .gate-posted').first()).toBeVisible();
    await follow(page, lang);
    await expect(followedGate(page).locator('.gate-big')).toHaveText(t.gatePosted('212', '1'));
    await state.poll([gate('214')]);
    await expect(banner(page).getByRole('alert')).toContainText(localized[lang].changed);
    await expect(followedGate(page).locator('.gate-big')).toHaveText(t.gatePosted('214'));
    await expect(followedGate(page)).toContainText(localized[lang].changedFrom);
    const warning = t.gateDisagree(t.gatePosted('214'), t.gatePosted('212', '1'));
    await expect(banner(page).locator('.gate-disagree-card')).toHaveText(t.gateDisagreeRow('212'));
    await expect(followedGate(page)).toContainText(warning);
    expect(await buzzes(page)).toBe(1);

    await page.screenshot({ path: info.outputPath(`changed-${lang}-390.png`), scale: 'css' });
    await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
    for (const [width, height] of [[390, 844], [320, 844], [320, 568]] as const) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const ok = await banner(page).getByRole('button', { name: 'OK' }).boundingBox();
      expect(ok?.width).toBeGreaterThanOrEqual(44);
      expect(ok?.height).toBeGreaterThanOrEqual(44);
      const box = await banner(page).boundingBox(), menu = await page.locator('.tab-bar').boundingBox();
      expect(box!.y + box!.height).toBeLessThanOrEqual(menu!.y);
      expect(ok!.y + ok!.height).toBeLessThanOrEqual(box!.y + box!.height);
      await page.screenshot({ path: info.outputPath(`changed-${lang}-${width}x${height}-large.png`), scale: 'css' });
    }
    const { violations } = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect(violations.map(v => [v.id, v.nodes.map(n => n.target)])).toEqual([]);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.screenshot({ path: info.outputPath(`changed-${lang}-desktop.png`), scale: 'css' });
    if (lang === 'es') {
      // The Household look is always light. Exercise the shared dark theme tokens with its overrides removed.
      await page.evaluate(() => document.documentElement.removeAttribute('data-look'));
      await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
      const dark = await new AxeBuilder({ page }).include('.gate-alert-banner').include('.followed-gate')
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
      expect(dark.violations.map(v => [v.id, v.nodes.map(n => n.target)])).toEqual([]);
      await page.screenshot({ path: info.outputPath('changed-es-dark.png'), scale: 'css' });
    }
    await page.setViewportSize({ width: 320, height: 844 });
    await banner(page).getByRole('button', { name: 'OK' }).focus();
    await page.keyboard.press('Enter');
    await expect(banner(page)).toHaveCount(0);
  });
}

test('an already-posted gate is the baseline when following starts', async ({ page }) => {
  await setup(page, 'en', [gate212]);
  await expect(page.locator('.dep .gate-posted').first()).toBeVisible();
  await follow(page);
  await expect(followedGate(page).locator('.gate-big')).toHaveText('Gate 212, door 1');
  await expect(banner(page)).toHaveCount(0);
  expect(await buzzes(page)).toBe(0);
});

test('a waiting rider gets the alert and continued gate checks on Household until they unlock', async ({ page }) => {
  const state = await setup(page);
  await follow(page);
  await expect(followedGate(page)).toHaveText(strings.en.gateWatch.none);
  await page.getByRole('button', { name: strings.en.busLock.begin, exact: true }).click();
  await page.locator('[data-tab="household"]').click();
  await expect(followedGate(page)).toHaveCount(0);
  await state.poll([gate212]);
  await expect(banner(page).getByRole('alert')).toHaveText(localized.en.posted);
  await state.poll([gate('214')]);
  await expect(banner(page).getByRole('alert')).toContainText(localized.en.changed);
  expect(await buzzes(page)).toBe(2);
  await banner(page).getByRole('button', { name: 'OK' }).click();
  await page.locator('.lock-return button').click();
  await expect(followedGate(page).locator('.gate-big')).toHaveText('Gate 214');
  await page.getByRole('button', { name: strings.en.unlockBus, exact: true }).click();
  await page.locator('[data-tab="household"]').click();
  const stopped = state.calls();
  await page.clock.runFor(2 * pollMs);
  expect(state.calls()).toBe(stopped);
});

test('losing a gate clears the banner and a reappearing gate stays quiet', async ({ page }) => {
  const state = await setup(page);
  await follow(page);
  await expect(followedGate(page)).toHaveText(strings.en.gateWatch.none);
  await state.poll([gate212]);
  await expect(banner(page)).toBeVisible();
  await state.poll([]);
  await expect(followedGate(page).locator('p')).toHaveText(['Last seen: gate 212, door 1', "Dale can't confirm it now, so check the terminal screens."]);
  await expect(banner(page)).toHaveCount(0);
  await state.poll([gate212]);
  await expect(followedGate(page).locator('.gate-big')).toHaveText('Gate 212, door 1');
  await expect(banner(page)).toHaveCount(0);
  expect(await buzzes(page)).toBe(1);
});

test('an arrived rider sees a new posting without an alert', async ({ page }) => {
  const state = await setup(page);
  await follow(page);
  await expect(followedGate(page)).toHaveText(strings.en.gateWatch.none);
  await page.getByRole('button', { name: strings.en.busLock.begin, exact: true }).click();
  await page.getByRole('button', { name: strings.en.busLock.arrived, exact: true }).click();
  await expect(page.locator('.bus-lock')).toContainText(strings.en.busLock.phase.arrived);
  await state.poll([gate212]);
  await expect(followedGate(page).locator('.gate-big')).toHaveText('Gate 212, door 1');
  await expect(banner(page)).toHaveCount(0);
  expect(await buzzes(page)).toBe(0);
});

test('a followed bus does not poll while Dale is hidden', async ({ page }) => {
  const state = await setup(page);
  await follow(page);
  await expect(followedGate(page)).toHaveText(strings.en.gateWatch.none);
  const visibility = (value: 'hidden' | 'visible') => page.evaluate(state => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
    document.dispatchEvent(new Event('visibilitychange'));
  }, value);
  await visibility('hidden');
  state.reply([gate212]);
  const hiddenCalls = state.calls();
  await page.clock.runFor(2 * pollMs);
  expect(state.calls()).toBe(hiddenCalls);
  expect(await buzzes(page)).toBe(0);
  await visibility('visible');
  await expect(banner(page).getByRole('alert')).toHaveText(localized.en.posted);
  expect(await buzzes(page)).toBe(1);
});

test('locking the phone or a late door number does not dismiss an alert the rider has not closed', async ({ page }) => {
  const state = await setup(page);
  await follow(page);
  await expect(followedGate(page)).toHaveText(strings.en.gateWatch.none);
  await state.poll([gate('212')]);
  await expect(banner(page).getByRole('alert')).toHaveText('Gate 212 is posted for your 165 bus at 7:15 AM.');
  const visibility = (value: 'hidden' | 'visible') => page.evaluate(state => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
    document.dispatchEvent(new Event('visibilitychange'));
  }, value);
  state.reply('failure');
  await visibility('hidden');
  await visibility('visible');
  await expect(followedGate(page)).toContainText('Last seen: gate 212');
  await expect(banner(page)).toHaveCount(0);
  await state.poll([gate212]);
  await expect(banner(page).getByRole('alert')).toHaveText(localized.en.posted);
  // A door NJ Transit takes back leaves the banner too, without another buzz.
  await state.poll([gate('212')]);
  await expect(banner(page).getByRole('alert')).toHaveText('Gate 212 is posted for your 165 bus at 7:15 AM.');
  expect(await buzzes(page)).toBe(1);
  await state.poll([gate('212', { door: '2' })]);
  await expect(banner(page).getByRole('alert')).toHaveText('Your 165 bus at 7:15 AM moved to gate 212, door 2. It was gate 212, door 1.');
  expect(await buzzes(page)).toBe(2);
  // With no door posted, "moved to gate 212, it was gate 212" would make no sense, so the banner waits.
  await state.poll([gate('212')]);
  await expect(banner(page)).toHaveCount(0);
  await expect(followedGate(page).locator('.gate-big')).toHaveText('Gate 212');
  await state.poll([gate('212', { door: '2' })]);
  await banner(page).getByRole('button', { name: 'OK' }).click();
  await state.poll([gate212]);
  await banner(page).getByRole('button', { name: 'OK' }).click();
  await state.poll([gate212]);
  await expect(banner(page)).toHaveCount(0);
});

for (const failure of ['failure', 'unavailable'] as const) {
  test(`a first check with ${failure} leaves the first good answer as the baseline`, async ({ page }) => {
    const state = await setup(page, 'en', failure);
    await follow(page);
    await expect(followedGate(page)).toHaveText('Checking for a gate…');
    await page.clock.runFor(10_000);
    await expect(followedGate(page)).toHaveText("Gate information isn't loading right now. Dale keeps trying.");
    await expect(banner(page)).toHaveCount(0);
    await state.poll([gate212]);
    await expect(followedGate(page).locator('.gate-big')).toHaveText('Gate 212, door 1');
    await expect(banner(page)).toHaveCount(0);
    expect(await buzzes(page)).toBe(0);
  });
}

test("a failed check of the bus's own route never reads as no gate, and the gate still alerts afterwards", async ({ page }) => {
  const state = await setup(page), words = strings.en.gateWatch;
  await follow(page);
  await expect(followedGate(page)).toHaveText(words.none);
  for (const failed of ['unavailable', 'quota-paused', 'stale'] as const) {
    state.route(failed);
    await state.poll([]);
    await expect(followedGate(page)).toHaveText(words.unavailable);
    state.route('ready');
    await state.poll([]);
    await expect(followedGate(page)).toHaveText(words.none);
  }
  // A check that was already 175 seconds old stops counting five seconds later, without waiting for the next poll.
  state.checkedAgo(175_000);
  await state.poll([]);
  await expect(followedGate(page)).toHaveText(words.none);
  await page.clock.fastForward(6_000);
  await expect(followedGate(page)).toHaveText(words.unavailable);
  state.checkedAgo(0);
  // A gate posted moments ago is still shown when the next check of its route fails.
  await state.poll([gate212]);
  await expect(banner(page).getByRole('alert')).toHaveText(localized.en.posted);
  state.route('unavailable');
  await state.poll([{ ...gate212, ageMs: 31_000 }]);
  await expect(banner(page).getByRole('alert')).toHaveText(localized.en.posted);
  await expect(followedGate(page).locator('.gate-big')).toHaveText('Gate 212, door 1');
  expect(await buzzes(page)).toBe(1);
});

test('a different trip or a different boarding call never supplies a gate for the lock', async ({ page }) => {
  const state = await setup(page);
  await follow(page);
  await expect(followedGate(page)).toHaveText(strings.en.gateWatch.none);
  await state.poll([gate('213', { tripInstanceId: 'other@20261126' })]);
  await expect(followedGate(page)).toHaveText(strings.en.gateWatch.none);
  await state.poll([gate('215', { boardingIndex: 1 })]);
  await expect(followedGate(page)).toHaveText(strings.en.gateWatch.none);
  await expect(banner(page)).toHaveCount(0);
  expect(await buzzes(page)).toBe(0);
  await state.poll([gate212]);
  await expect(banner(page).getByRole('alert')).toHaveText(localized.en.posted);
  expect(await buzzes(page)).toBe(1);
});

test('a confirmed empty receipt expires even when all later polls fail', async ({ page }) => {
  const state = await setup(page);
  await follow(page);
  await expect(followedGate(page)).toHaveText(strings.en.gateWatch.none);
  state.reply('failure');
  await page.clock.runFor(GATE_MAX_AGE_MS - pollMs);
  await expect(followedGate(page)).toHaveText(strings.en.gateWatch.none);
  await page.clock.runFor(2 * pollMs);
  await expect(followedGate(page)).toHaveText(strings.en.gateWatch.unavailable);
  expect(await buzzes(page)).toBe(0);
});

test('a posted gate expires from the banner before the receipt expires', async ({ page }) => {
  const state = await setup(page);
  await follow(page);
  await expect(followedGate(page)).toHaveText(strings.en.gateWatch.none);
  await state.poll([{ ...gate212, ageMs: GATE_MAX_AGE_MS - 10_000 }]);
  await expect(banner(page)).toBeVisible();
  await page.clock.runFor(10_000);
  await expect(banner(page)).toHaveCount(0);
  await expect(followedGate(page)).toContainText('Last seen: gate 212, door 1');
});
