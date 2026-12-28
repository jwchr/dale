import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { dataset, NOW } from '../helpers/gates';
import { strings } from '../../src/ui/i18n';
import { GATE_MAX_AGE_MS } from '../../src/domain/gate';
import { openMoreDetails } from '../helpers/moreDetails';
const API = 'https://dale-live.test.workers.dev';
test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
// The default posted gate matches NJ Transit's printed 165 rule for this hour (212, door 1), so no mismatch warning.
async function setup(page: Page, lang: 'en' | 'es', ageMs = 40_000, gate = '212', door = '1', trips = 1) {
  let calls = 0, fail = false;
  await page.clock.install({ time: NOW });
  await page.addInitScript(({ lang, trips }) => {
    localStorage.setItem('arriba.favorites.v1.g2', JSON.stringify(Array.from({ length: trips }, (_, i) => ({ id: `gate-fixture${i || ''}`, label: `Commute${i || ''}`, fromStopId: 'p', toStopId: 'd', routeIds: ['r'] }))));
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang, skin: 'clean', theme: 'light', count: 3 }));
  }, { lang, trips });
  await page.route(API + '/**', async r => {
    if (r.request().url() === API + '/v1/schedule') return r.fulfill({ json: dataset, headers: { 'access-control-allow-origin': '*' } });
    if (r.request().url() === API + '/v1/gates') {
      calls++;
      if (fail) return r.abort('failed');
      return r.fulfill({ json: { v: 1, schemaVersion: 1, feedVersion: dataset.meta.feedVersion, postings: [{ tripInstanceId: 't@20261126', boardingIndex: 0, gate, door, source: 'njt-departurevision', ageMs }] }, headers: { 'access-control-allow-origin': '*' } });
    }
    return r.abort('failed');
  });
  await page.goto('/?live=1&now=2026-11-26T07:00');
  await expect(page.locator('.dep-gate[data-status="posted"]').first()).toBeVisible();
  return { calls: () => calls, fail: () => { fail = true; } };
}

for (const lang of ['en', 'es'] as const) test(`posted gate on home and trip, with no source line (${lang})`, async ({ page }, info) => {
  const state = await setup(page, lang), t = strings[lang];
  const row = page.locator('.dep-gate[data-status="posted"]').first();
  await expect(row.locator('.gate-posted')).toHaveText(t.gatePosted('212', '1'));
  await expect(row).toHaveText(t.gatePosted('212', '1'));
  await page.screenshot({ path: info.outputPath(`home-${lang}.png`), fullPage: true });
  await page.locator('.dep').filter({ has: page.locator('.dep-gate[data-status="posted"]') }).first().click();
  await openMoreDetails(page);
  await expect(page.locator('.gate-big')).toHaveText(t.gatePosted('212', '1'));
  await expect(page.locator('.gate-source')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath(`trip-${lang}.png`), fullPage: true });
  await page.addStyleTag({ content: 'html { font-size: 125% !important; }' });
  await page.getByRole('button').first().focus();
  await page.keyboard.press('Tab');
  expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe('BODY');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath(`trip-large-${lang}.png`), fullPage: true });
  expect(state.calls()).toBe(1);
});
for (const skew of [-120_000, 120_000]) test(`expires on the phone despite ${skew} ms clock skew and failed polling`, async ({ page }) => {
  const state = await setup(page, 'en', GATE_MAX_AGE_MS - 1000); state.fail();
  await page.clock.setSystemTime(NOW + skew);
  // Response time may include a few milliseconds. Check the final safe interval, then cross expiry.
  await expect(page.locator('.dep-gate[data-status="posted"]').first()).toBeVisible();
  await page.clock.runFor(999);
  await expect(page.locator('.dep-gate[data-status="posted"]')).toHaveCount(0);
  await expect(page.locator('.dep-gate').first()).toContainText(strings.en.gateUnknown);
});
// D113: no source, age or "may not be real time" line next to a gate, however old the posting is.
for (const lang of ['en', 'es'] as const) test(`an older posted gate still shows only the gate (${lang})`, async ({ page }) => {
  await setup(page, lang, 60_001);
  await expect(page.locator('.dep-gate[data-status="posted"]').first()).toHaveText(strings[lang].gatePosted('212', '1'));
});
test('hiding clears evidence and resume waits for a successful refetch; no polling on unrelated screens', async ({ page }) => {
  const state = await setup(page, 'en'); state.fail();
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); });
  await expect(page.locator('.dep-gate[data-status="posted"]')).toHaveCount(0);
  const before = state.calls(); await page.clock.runFor(60_000); expect(state.calls()).toBe(before);
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' }); document.dispatchEvent(new Event('visibilitychange')); });
  await expect.poll(() => state.calls()).toBe(before + 1);
  await expect(page.locator('.dep-gate[data-status="posted"]')).toHaveCount(0);
  await page.locator('[data-tab="household"]').click();
  const afterSettings = state.calls(); await page.clock.runFor(31_000); expect(state.calls()).toBe(afterSettings);
});

test('demo mode never requests live gates', async ({ page }) => {
  let calls = 0;
  await page.clock.install({ time: NOW });
  await page.route(API + '/**', r => {
    if (r.request().url() === API + '/v1/gates') calls++;
    return r.abort('failed');
  });
  await page.goto('/?live=1&now=2026-11-26T07:00&demo');
  await expect(page.locator('.demo-banner')).toBeVisible();
  await page.clock.runFor(31_000);
  expect(calls).toBe(0);
});

for (const lang of ['en', 'es'] as const) test(`a posted gate that differs from the printed 165 schedule gets a warning (${lang})`, async ({ page }, info) => {
  await setup(page, lang, 40_000, '222', '3');
  const t = strings[lang], row = page.locator('.dep-gate[data-status="posted"]').first();
  await expect(row.locator('.gate-posted')).toHaveText(t.gatePosted('222', '3'));
  await expect(row.locator('.gate-disagree')).toHaveText(t.gateDisagreeRow('212'));
  await page.screenshot({ path: info.outputPath(`warn-home-${lang}.png`), fullPage: true });
  await page.locator('.dep').filter({ has: page.locator('.dep-gate[data-status="posted"]') }).first().click();
  await openMoreDetails(page);
  await expect(page.locator('.gate-big')).toHaveText(t.gatePosted('222', '3'));
  await expect(page.locator('.gate-disagree-card')).toHaveText(t.gateDisagree(t.gatePosted('222', '3'), t.gatePosted('212', '1')));
  await page.addStyleTag({ content: 'html { font-size: 125% !important; }' });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath(`warn-trip-${lang}.png`), fullPage: true });
});

test('a posted gate that matches the printed schedule gets no warning', async ({ page }) => {
  await setup(page, 'en');
  await expect(page.locator('.gate-disagree, .gate-disagree-card')).toHaveCount(0);
});

test('the gate warning is readable on the black boards of the other trips too', async ({ page }, info) => {
  await setup(page, 'en', 40_000, '222', '3', 2);
  const warning = page.locator('.fav:not(.fav-dashboard) .gate-disagree').first();
  await expect(warning).toHaveText(strings.en.gateDisagreeRow('212'));
  await page.clock.resume();
  await warning.locator('xpath=ancestor::li[1]').screenshot({ path: info.outputPath('other-trip-warning.png') });
  const { violations } = await new AxeBuilder({ page }).include('.fav:not(.fav-dashboard) .gate-disagree').withRules(['color-contrast']).analyze();
  expect(violations).toEqual([]);
});
