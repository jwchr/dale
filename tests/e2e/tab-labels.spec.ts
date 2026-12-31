import { expect, test, type Page } from '@playwright/test';

// Bottom tabs with enlarged text on a narrow phone: a label may wrap between words but never split a word
// ("Dashbo / ard", screenshot review, Dec 3, 2026), and every word stays inside its own tab.
test.use({ serviceWorkers: 'block' });

async function open(page: Page, lang: 'en' | 'es', scale: number, width: number) {
  await page.addInitScript(({ lang }) => {
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang, theme: 'light' }));
  }, { lang });
  await page.setViewportSize({ width, height: 800 });
  await page.goto('/?printed=1&now=2026-11-04T07:50');
  await page.evaluate(s => { document.documentElement.style.fontSize = `${s}%`; }, scale);
  await expect(page.locator('.tab-bar .tab-label').first()).toBeVisible();
}

/** Each word of each label, with the lines it was drawn on and whether a hyphen was added at the break. */
function wordLines(page: Page) {
  return page.locator('.tab-bar .tab-label').evaluateAll(labels => labels.flatMap(label => {
    const text = label.firstChild as Text;
    const words: { word: string; lines: number; inside: number }[] = [];
    for (const m of text.data.matchAll(/\S+/g)) {
      const range = document.createRange();
      const lines = new Set<number>();
      for (let i = m.index; i < m.index + m[0].length; i++) {
        range.setStart(text, i); range.setEnd(text, i + 1);
        const r = range.getBoundingClientRect();
        if (r.width > 0) lines.add(Math.round(r.top));
      }
      const box = label.closest('.tab')!.getBoundingClientRect();
      range.setStart(text, m.index); range.setEnd(text, m.index + m[0].length);
      const wr = range.getBoundingClientRect();
      words.push({ word: m[0], lines: lines.size, inside: wr.left >= box.left - 0.5 && wr.right <= box.right + 0.5 ? 1 : 0 });
    }
    return words;
  }));
}

for (const width of [320, 360, 390]) for (const lang of ['en', 'es'] as const) for (const scale of [100, 150, 200]) {
  test(`tab labels keep each word whole at ${scale}% text, ${width} px (${lang})`, async ({ page }) => {
    await open(page, lang, scale, width);
    const words = await wordLines(page);
    expect(words.length).toBeGreaterThan(5);
    for (const w of words) {
      expect(w.inside, `${w.word} stays inside its tab`).toBe(1);
      expect(w.lines, `${w.word} drawn on one line`).toBe(1);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scroll').toBe(true);
    const bar = await page.locator('.tab-bar li').evaluateAll(items => items.map(li => li.getBoundingClientRect()).map(r => [r.left, r.right]));
    expect(bar.every(([l, r]) => l >= 0 && r <= width), `every tab on screen: ${JSON.stringify(bar)}`).toBe(true);
    // Six tabs share the bar, so a short word like "Stats" is as easy to tap as a long one.
    const taps = await page.locator('.tab-bar .tab').evaluateAll(tabs => tabs.map(tab => tab.getBoundingClientRect().width));
    expect(Math.min(...taps), `every tab is wide enough to tap: ${JSON.stringify(taps)}`).toBeGreaterThanOrEqual(44);
    // Neighboring words never run together ("DashboardSchedules").
    const gaps = await page.locator('.tab-bar .tab-label').evaluateAll(labels => labels.map(label => { const range = document.createRange(); range.selectNodeContents(label); return range.getBoundingClientRect(); })
      .flatMap((box, i, all) => i ? [box.left - all[i - 1]!.right] : []));
    expect(Math.min(...gaps), `labels stay apart: ${JSON.stringify(gaps)}`).toBeGreaterThanOrEqual(4);
    // Labels never get smaller than the normal size (0.68 of 16 px), and on a 360 px or wider phone they grow
    // with the rider's text size; on a 320 px phone six whole-word labels only fit at the normal size.
    const px = await page.locator('.tab').first().evaluate(el => parseFloat(getComputedStyle(el).fontSize));
    expect(px).toBeGreaterThanOrEqual(10.8);
    if (scale > 100 && width >= 360) expect(px).toBeGreaterThan(11.2);
    await page.locator('.tab-bar').screenshot({ path: `test-results/tab-labels-${width}-${lang}-${scale}.png` });
  });
}
