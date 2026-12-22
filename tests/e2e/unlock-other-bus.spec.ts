import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { strings, type Lang } from '../../src/ui/i18n';

// Owner, Dec 4 2026: while locked onto one bus, the rider can unlock it from the bus they are looking at.
// Two explicit taps (Unlock that bus, then Lock onto this bus): the lock never switches by itself.
test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });

const MORE = { en: 'More details', es: 'Más detalles' } as const;

async function open(page: Page, lang: Lang) {
  await page.addInitScript(lang => {
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang, skin: 'clean', theme: 'light', count: 3 }));
    localStorage.setItem('arriba.favorites.v1', JSON.stringify([{ id: 'unlock-test', label: 'Demo trip', fromStopId: 'D2', toStopId: 'PABT', routeIds: ['R165', 'R165T'] }]));
  }, lang);
  await page.goto('/?now=2026-11-04T07:50&demo');
}

for (const lang of ['en', 'es'] as const) {
  test(`locked onto one bus, the rider unlocks it from another bus and then locks the new one (${lang})`, async ({ page }) => {
    const t = strings[lang];
    await open(page, lang);
    await page.locator('.dep').first().click();
    await page.getByRole('button', { name: t.lockBus, exact: true }).click();
    await page.getByRole('button', { name: t.busLock.begin, exact: true }).click();
    await page.getByRole('button', { name: t.back, exact: true }).click();
    await page.locator('.dep').nth(2).click();

    await expect(page.getByText(t.busLock.anotherLock).first()).toBeVisible();
    await expect(page.getByRole('button', { name: t.lockBus, exact: true })).toHaveCount(0);
    const unlock = page.getByRole('button', { name: t.busLock.unlockOther, exact: true }).first();
    await expect(unlock).toBeVisible();
    // Design check: a safe touch target, full width like the other bus-check buttons.
    const box = await unlock.boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);
    expect(box!.width).toBeGreaterThan(300);
    expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: `test-results/unlock-other-${lang}-390.png`, fullPage: true });

    await unlock.click();
    // Unlocking does not lock the new bus: the rider still has to choose it.
    await expect(page.getByText(t.busLock.anotherLock)).toHaveCount(0);
    await expect(page.getByRole('button', { name: t.busLock.begin, exact: true })).toHaveCount(0);
    const lockNew = page.getByRole('button', { name: t.lockBus, exact: true });
    await expect(lockNew).toBeVisible();
    await lockNew.click();
    await expect(page.getByRole('button', { name: t.busLock.begin, exact: true })).toBeVisible();
  });

  test(`"Scheduled only" explains itself on hover (${lang})`, async ({ page }) => {
    const t = strings[lang];
    await open(page, lang);
    const badge = page.getByText(t.scheduledOnly, { exact: true }).first();
    await expect(badge).toBeVisible();
    await expect(badge).toHaveAttribute('title', t.scheduledOnlyWhy);
  });

  // Roadmap A15: a hover title never shows on a phone, so on the bus page the reason opens on a tap.
  test(`"Scheduled only" on the bus page opens its reason on a tap (${lang})`, async ({ page }) => {
    const t = strings[lang];
    await open(page, lang);
    await page.locator('.dep').first().click();
    await page.getByRole('button', { name: MORE[lang], exact: true }).click();
    const why = page.locator('.sched-why');
    await expect(why.locator('summary')).toHaveText(t.scheduledOnly);
    await expect(why.getByText(t.scheduledOnlyWhy, { exact: true })).toBeHidden();
    await why.locator('summary').click();
    await expect(why.getByText(t.scheduledOnlyWhy, { exact: true })).toBeVisible();
    expect((await why.locator('summary').boundingBox())!.height).toBeGreaterThanOrEqual(44);
  });

  // Neon Dec04 zi: the same unlock button on the earlier-buses list.
  test(`locked onto one bus, the rider unlocks it from the earlier-buses list (${lang})`, async ({ page }) => {
    const t = strings[lang];
    await page.addInitScript(lang => {
      localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang, skin: 'household', theme: 'light' }));
      localStorage.setItem('arriba.favorites.v1', JSON.stringify([{ id: 'demo-commute', label: 'Demo commute', fromStopId: 'D1', toStopId: 'PABT', routeIds: ['R165'] }]));
    }, lang);
    await page.goto('/?demo=1&now=2026-11-04T07:20');
    await page.locator('.dep').first().click();
    await page.getByRole('button', { name: t.lockBus, exact: true }).click();
    await page.getByRole('button', { name: t.busLock.begin, exact: true }).click();
    await page.getByRole('button', { name: t.back, exact: true }).click();
    await page.getByRole('button', { name: lang === 'es' ? /^Acaba de salir/ : /^Just left/ }).click();
    const list = page.locator('.earlier-buses');
    await expect(list).toContainText(t.busLock.anotherLock);
    await list.getByRole('button', { name: t.busLock.unlockOther, exact: true }).click();
    await expect(list).not.toContainText(t.busLock.anotherLock);
    await expect(list.getByRole('button', { name: t.busLock.unlockOther, exact: true })).toHaveCount(0);
  });
}
