import { expect, type Page } from '@playwright/test';

/** The departure panel opens on the bus check; everything else waits under "More details" (Dec 2, 2026). */
export async function openMoreDetails(page: Page) {
  const more = page.locator('.bus-check-more');
  await expect(more).toBeVisible();
  if (await more.getAttribute('aria-expanded') !== 'true') await more.click();
  await expect(more).toHaveAttribute('aria-expanded', 'true');
}
