import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { strings } from '../../src/ui/i18n';
test.use({ serviceWorkers: 'block' });
async function demoTrip(page: Page, lock = true) {
  await page.goto('/?now=2026-11-04T07:50&demo');
  await page.getByRole('button', { name: 'Find a stop', exact: true }).first().click();
  await page.getByRole('searchbox').fill('90002');
  await page.getByRole('button', { name: /Maple Ave & Main St \((?:to NYC|hacia Nueva York)\)/ }).click();
  await page.getByRole('button', { name: /Port Authority Bus Terminal/ }).click();
  await page.getByRole('button', { name: 'Save trip', exact: true }).first().click();
  await page.locator('.dep').first().click();
  if (lock) await page.getByRole('button', { name: 'Lock onto this bus' }).click();
}
for (const lang of ['en', 'es'] as const) test(`Penn rehearsal, return, storage and accessibility (${lang})`, async ({ page }) => {
  await page.addInitScript((language) => localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang: language })), lang);
  await page.goto('/?printed=1&now=2026-11-04T07:50');
  const j = strings[lang].journey;
  await page.getByRole('button', { name: j.trainMode }).click();
  await page.locator('.journey-checklist > summary').click();
  await expect(page.getByText(j.practiceNote)).toBeVisible();
  await page.getByRole('combobox', { name: j.station, exact: true }).selectOption('essex');
  await page.getByRole('button', { name: strings[lang].reverse, exact: true }).click();
  await page.getByRole('button', { name: j.next, exact: true }).click();
  await expect(page.getByRole('heading', { name: j.railReturn(j.stations.essex)[1]!.title })).toBeFocused();
  await page.getByRole('button', { name: j.trainMode, exact: true }).click();
  await expect(page.getByRole('heading', { name: j.railReturn(j.stations.essex)[1]!.title })).toBeVisible();
  await page.locator('.journey-help > summary').click();
  await page.getByText(j.walks, { exact: true }).click();
  await page.getByLabel(j.walkLabel(j.stations.essex)).fill('7');
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(violations).toEqual([]);
  await expect(page.getByRole('link', { name: j.tickets })).toHaveAttribute('href', 'https://webtickets.njtransit.com/');
  await page.reload();
  await page.getByRole('button', { name: j.trainMode }).click();
  await expect(page.getByRole('combobox', { name: j.station, exact: true })).toHaveValue('essex');
  await page.locator('.journey-checklist > summary').click();
  await expect(page.getByRole('heading', { name: j.railReturn(j.stations.essex)[1]!.title })).toBeVisible();
  await page.locator('.journey-help > summary').click();
  await page.getByText(j.walks, { exact: true }).click();
  await expect(page.getByLabel(j.walkLabel(j.stations.essex))).toHaveValue('7');
  await page.getByRole('button', { name: j.busMode, exact: true }).click();
  await page.getByRole('button', { name: j.trainMode, exact: true }).click();
  await expect(page.getByText(j.step(2, 5), { exact: true })).toBeVisible();
});
test('without a locked bus, the other-buses screen shows buses only', async ({ page }) => {
  await demoTrip(page, false);
  await page.getByRole('button', { name: 'More details' }).click();
  await page.locator('.rescue-open').click();
  await expect(page.locator('.rescue-list').first()).toBeVisible();
  await expect(page.locator('.other-rides')).toHaveCount(0);
});
test('GPS loss and an overdue wait offer alternatives while preserving the exact bus', async ({ page }) => {
  await demoTrip(page);
  await expect(page.locator('.signal-warning').getByText(strings.en.confidence.demoLost)).toHaveCount(0);
  await page.getByRole('button', { name: 'I’m waiting at this stop' }).click();
  await page.getByText('Try Bus Lock · invented demo only', { exact: true }).click();
  await page.getByRole('button', { name: 'Simulate GPS observations' }).click();
  await page.getByRole('button', { name: 'Advance 3 minutes' }).click();
  await expect(page.locator('.signal-warning').getByText(strings.en.confidence.demoLost)).toBeVisible();
  await page.locator('.bus-lock').getByRole('button', { name: strings.en.confidence.otherWays, exact: true }).click();
  // One place for every other way to go: other buses, cars and the train.
  const choice = page.locator('.other-rides');
  await expect(choice.getByRole('link', { name: 'Uber' })).toHaveAttribute('href', 'https://m.uber.com/');
  await expect(choice.getByRole('link', { name: 'Lyft' })).toHaveAttribute('href', 'https://www.lyft.com/rider');
  await choice.getByRole('button', { name: 'Penn Station guide', exact: true }).click();
  await expect(page.getByRole('heading', { name: strings.en.journey.title, exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Return to Bus Lock/ }).click();
  await expect(page.locator('.bus-lock .lock-phase')).toHaveText('Waiting at this stop');
  await page.getByText('Try Bus Lock · invented demo only', { exact: true }).click();
  await page.getByRole('button', { name: 'Simulate GPS observations' }).click();
  await expect(page.locator('.signal-warning').getByText(strings.en.confidence.demoLost)).toHaveCount(0);
  // At/past the due time the offer remains available even without a GPS-loss diagnosis.
  await page.getByRole('button', { name: 'Advance 12 minutes' }).click();
  await page.getByRole('button', { name: 'Advance 3 minutes' }).click();
  await expect(page.locator('.lock-waiting')).toContainText('arrival unconfirmed');
  const before = Number(await page.getByRole('progressbar').getAttribute('value'));
  await page.getByRole('button', { name: 'Advance 3 minutes' }).click();
  expect(Number(await page.getByRole('progressbar').getAttribute('value'))).toBeGreaterThan(before);
  await expect(page.getByText(strings.en.confidence.estimated, { exact: true })).toBeVisible();
  await expect(page.locator('.bus-lock').getByRole('button', { name: strings.en.confidence.otherWays, exact: true })).toBeVisible();
});
test('a failed basemap archive shows its fallback and leaves ride controls usable', async ({ page }) => {
  await page.route('**/*.pmtiles', (route) => route.fulfill({ status: 503, body: 'unavailable' }));
  await demoTrip(page);
  await page.getByRole('button', { name: 'I’m waiting at this stop' }).click();
  await page.getByRole('button', { name: 'Bus arrived', exact: true }).click();
  await page.getByRole('button', { name: 'I boarded', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  // The bus check map behind the dialog shows the same fallback; this test is about the ride-mode map.
  await expect(page.getByRole('dialog').getByText(strings.en.progress.mapFailed, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'I got off', exact: true }).click();
  await expect(page.locator('.lock-phase')).toHaveText('Session ended');
});
test('malformed saved lock is removed and does not blank the app', async ({ page }) => {
  await page.goto('/?printed=1&now=2026-11-04T07:50');
  await page.getByRole('button', { name: 'Find a stop', exact: true }).first().click();
  await page.getByRole('searchbox').fill('irvington');
  await page.getByRole('button', { name: /Irvington St\. \((?:to New York|hacia Nueva York)\)/ }).click();
  await page.getByRole('button', { name: /Port Authority Bus Terminal/ }).click();
  await page.getByRole('button', { name: 'Save trip', exact: true }).first().click();
  await page.locator('.dep').first().click();
  await page.getByRole('button', { name: 'Lock onto this bus' }).click();
  await page.evaluate(() => { const s = JSON.parse(localStorage.getItem('arriba.lock.v1')!); s.dep.pattern.stopIds = null; localStorage.setItem('arriba.lock.v1', JSON.stringify(s)); });
  // Train guidance is deliberately available before the schedule. Hold that request so this
  // test always crosses the loading boundary before checking Main's saved-lock validation.
  let releaseSchedule!: () => void;
  const scheduleReady = new Promise<void>((resolve) => { releaseSchedule = resolve; });
  await page.route('**/data/corridor.json', async (route) => { await scheduleReady; await route.continue(); });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('button', { name: strings.en.journey.trainMode })).toBeVisible();
  await expect(page.getByText(strings.en.loading, { exact: true })).toBeVisible();
  releaseSchedule();
  await expect(page.locator('.dep').first()).toBeVisible();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('arriba.lock.v1'))).toBeNull();
  await expect(page.locator('.lock-return')).toHaveCount(0);
});

test('an overdue wait without any GPS offers alternatives without a moving marker', async ({ page }) => {
  await demoTrip(page);
  await page.getByRole('button', { name: 'I’m waiting at this stop' }).click();
  await page.getByText('Try Bus Lock · invented demo only', { exact: true }).click();
  await page.getByRole('button', { name: 'Advance 12 minutes' }).click();
  await page.getByRole('button', { name: 'Advance 12 minutes' }).click();
  await expect(page.locator('.lock-waiting')).toContainText('arrival unconfirmed');
  await expect(page.getByRole('progressbar')).toHaveCount(0);
  await expect(page.locator('.signal-warning')).toHaveCount(0);
  await expect(page.locator('.bus-lock').getByRole('button', { name: strings.en.confidence.otherWays, exact: true })).toBeVisible();
});
