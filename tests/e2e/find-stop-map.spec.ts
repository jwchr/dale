import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { strings } from '../../src/ui/i18n';

// Find a stop (Jeff, Dec 4): direction choice, nearby stops on top, and a small numbered map.
// Only invented demo stops and an invented position next to them are used here.
test.use({ serviceWorkers: 'block', permissions: ['geolocation'], geolocation: { latitude: 40.8701, longitude: -74.04, accuracy: 25 } });

async function openFindStop(page: Page, lang: 'en' | 'es') {
  await page.addInitScript(lang => { localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang, theme: 'light' })); }, lang);
  await page.goto('/?now=2026-11-04T07:50&demo');
  await page.getByRole('button', { name: strings[lang].findStop, exact: true }).first().click();
}

for (const lang of ['en', 'es'] as const) {
  test(`nearby stops show on a numbered map, and tapping a pin goes to its card (${lang})`, async ({ page }) => {
    const t = strings[lang], outside: string[] = [];
    page.on('request', r => { const host = new URL(r.url()).hostname; if (host !== 'localhost') outside.push(host); });
    await page.setViewportSize({ width: 390, height: 844 });
    await openFindStop(page, lang);
    const nearby = page.locator('.near-me'), cards = nearby.locator('.results li');
    await expect(cards).toHaveCount(1);
    await expect(cards.first()).toHaveAttribute('data-n', '1');
    const map = nearby.getByRole('region', { name: t.nearMe.mapLabel });
    await expect(map.locator('canvas')).toBeVisible({ timeout: 15_000 });
    await expect(map).toHaveAttribute('data-pins', /^\d+,\d+$/, { timeout: 15_000 });
    await expect(map).toContainText('OpenStreetMap');
    // The map's own credits button speaks the app language too.
    await expect(map.locator('.maplibregl-ctrl-attrib-button')).toHaveAttribute('aria-label', t.nearMe.mapCredits);
    await expect(map.locator('canvas')).toHaveAttribute('aria-label', t.nearMe.mapTitle);
    // The rough-location status still says how exact distances are.
    await expect(nearby.getByRole('status')).toHaveText(t.nearMe.results(25));
    const [x, y] = (await map.getAttribute('data-pins'))!.split(',').map(Number);
    await map.locator('canvas').click({ position: { x: x!, y: y! } });
    await expect(cards.first().getByRole('button').first()).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const { violations } = await new AxeBuilder({ page }).include('.near-me').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect(violations.map(v => v.id)).toEqual([]);
    expect(outside).toEqual([]);
    await page.screenshot({ path: `test-results/find-stop-map-${lang}-390.png` });
  });

  test(`the direction choice filters nearby stops and name search (${lang})`, async ({ page }) => {
    const t = strings[lang];
    await openFindStop(page, lang);
    const nearby = page.locator('.near-me'), toNy = nearby.getByRole('button', { name: t.bound.ny, exact: true }), toNj = nearby.getByRole('button', { name: t.bound.nj, exact: true });
    await expect(toNy).toHaveAttribute('aria-pressed', 'true');
    await expect(nearby.locator('.results li')).toHaveCount(1);
    await expect(nearby.locator('.results')).toContainText(`Maple Ave & Main St ${strings[lang].stopToward('NYC')}`);
    await toNj.click();
    await expect(toNj).toHaveAttribute('aria-pressed', 'true');
    await expect(toNy).toHaveAttribute('aria-pressed', 'false');
    await expect(nearby.locator('.results li')).toHaveCount(1);
    await expect(nearby.locator('.results')).toContainText(`Maple Ave & Main St ${strings[lang].stopToward('Demo Terminal')}`);
    const input = page.locator('#stop-search'), found = page.locator('search').getByRole('button', { name: /Maple Ave/ });
    await input.fill('Maple');
    await expect(found).toHaveCount(1);
    await expect(found).toContainText(strings[lang].stopToward('Demo Terminal'));
    await toNy.click();
    await expect(found).toHaveCount(1);
    await expect(found).toContainText(strings[lang].stopToward('NYC'));
  });

  test(`a map that cannot draw says so and the list still works (${lang})`, async ({ page }) => {
    const t = strings[lang];
    await openFindStop(page, lang);
    const nearby = page.locator('.near-me'), canvas = nearby.locator('.near-map canvas');
    await expect(canvas).toBeVisible({ timeout: 15_000 });
    await canvas.evaluate(c => c.dispatchEvent(new Event('webglcontextlost', { cancelable: true })));
    await expect(nearby.getByRole('note')).toHaveText(t.nearMe.mapFailed);
    await expect(nearby.locator('.near-map')).toHaveCount(0);
    // Map numbers go with the map, so none point at nothing.
    await expect(nearby.locator('.results')).not.toHaveClass(/numbered/);
    await expect(nearby.locator('.results li[data-n]')).toHaveCount(0);
    // After a search hides the list and is cleared, a new map gets a fresh try and the numbers come back.
    await page.locator('#stop-search').fill('Maple');
    await expect(nearby.locator('.results')).toHaveCount(0);
    await page.locator('#stop-search').fill('');
    await expect(nearby.locator('.near-map canvas')).toBeVisible({ timeout: 15_000 });
    await expect(nearby.locator('.results li').first()).toHaveAttribute('data-n', '1');
    await nearby.locator('.results .stop-choice').first().click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(`Maple Ave & Main St ${strings[lang].stopToward('NYC')}`);
  });

  test(`a name that only matches stops going the other way says to try the other direction (${lang})`, async ({ page, context }) => {
    const t = strings[lang];
    await context.clearPermissions();
    await openFindStop(page, lang);
    await page.locator('#stop-search').fill('Port Authority');
    await expect(page.locator('search').getByRole('status')).toHaveText(t.bound.searchNone);
    await page.locator('#stop-search').fill('zzzz');
    await expect(page.locator('search').getByRole('status')).toHaveText(t.noResults);
    await page.locator('.near-me').getByRole('button', { name: t.bound.nj, exact: true }).click();
    await page.locator('#stop-search').fill('Port Authority');
    await expect(page.locator('search .stop-choice').first()).toContainText('Port Authority');
  });

  test(`if the map's code cannot load, the note shows and the list stays (${lang})`, async ({ page }) => {
    const t = strings[lang];
    await page.route(/\/NearMap-[^/]*\.js$/, r => r.abort());
    await openFindStop(page, lang);
    const nearby = page.locator('.near-me');
    await expect(nearby.getByRole('note')).toHaveText(t.nearMe.mapFailed);
    await expect(nearby.locator('.results li')).toHaveCount(1);
    await expect(nearby.locator('.results li[data-n]')).toHaveCount(0);
  });

  test(`tapping Stops near me during a search clears it and shows nearby stops (${lang})`, async ({ page }) => {
    const t = strings[lang];
    await openFindStop(page, lang);
    const nearby = page.locator('.near-me');
    await expect(nearby.locator('.results li')).toHaveCount(1);
    await page.locator('#stop-search').fill('Maple');
    await expect(nearby.locator('.results')).toHaveCount(0);
    await nearby.getByRole('button', { name: t.nearMe.button, exact: true }).click();
    await expect(page.locator('#stop-search')).toHaveValue('');
    await expect(nearby.locator('.results li')).toHaveCount(1);
  });
}

test('no map until there is a location', async ({ page, context }) => {
  await context.clearPermissions();
  await openFindStop(page, 'en');
  await expect(page.locator('.near-map')).toHaveCount(0);
  await expect(page.locator('.near-me')).toContainText(strings.en.nearMe.explain);
});

for (const lang of ['en', 'es'] as const) {
  test(`at Port Authority, going toward New York says to try the other way (${lang})`, async ({ page, context }) => {
    const t = strings[lang];
    await context.setGeolocation({ latitude: 40.757, longitude: -73.991, accuracy: 25 });
    await openFindStop(page, lang);
    const nearby = page.locator('.near-me');
    await expect(nearby.getByRole('status')).toHaveText(t.nearMe.noneThisWay(500));
    await nearby.getByRole('button', { name: t.bound.nj, exact: true }).click();
    await expect(nearby.locator('.results li')).toHaveCount(1);
    await expect(nearby.locator('.results')).toContainText('Port Authority');
  });

  test(`a town with no stops going the chosen way says so (${lang})`, async ({ page, context }) => {
    const t = strings[lang];
    await context.clearPermissions();
    await openFindStop(page, lang);
    const nearby = page.locator('.near-me');
    await nearby.getByRole('button', { name: t.bound.nj, exact: true }).click();
    await page.locator('.city-choice', { hasText: t.commuteNewYork }).click();
    await expect(page.locator('.city-stop-results .stop-choice')).toHaveCount(1);
    await nearby.getByRole('button', { name: t.bound.ny, exact: true }).click();
    await expect(page.locator('.city-stop-results .stop-choice')).toHaveCount(0);
    await expect(page.locator('search').getByRole('status')).toHaveText(t.bound.townNone);
  });
}
