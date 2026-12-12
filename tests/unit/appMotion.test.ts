import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const styles = readFileSync(new URL('../../src/ui/styles.css', import.meta.url), 'utf8');
const dashboard = readFileSync(new URL('../../src/ui/dashboard.css', import.meta.url), 'utf8');

it('limits the Now and alight glows to motion-enabled foreground views and compositor properties', () => {
  for (const [css, selector, animation] of [
    [styles, ".stop-list li[data-role='alight']::after", 'alight-pulse'],
    [dashboard, '.dep-tile[data-now]::after', 'dep-now-glow'],
  ] as const) {
    expect(new RegExp('@media \\(prefers-reduced-motion: no-preference\\) \\{[^}]+animation: ' + animation).test(css)).toBe(true);
    const rules = css.match(new RegExp('@keyframes ' + animation + ' \\{((?:[^{}]|\\{[^{}]*\\})*)\\}'))?.[1];
    expect(rules).toBeDefined();
    expect(rules).toMatch(/opacity:/);
    expect(rules).not.toMatch(/box-shadow:/);
    const paused = (styles + dashboard).match(/:root\[data-page-visible='false'\][^{]*\{\s*animation-play-state: paused;\s*\}/g);
    expect(paused?.some(rule => rule.includes(selector))).toBe(true);
  }
});
