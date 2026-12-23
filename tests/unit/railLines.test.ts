import { expect, it } from 'vitest';
import { contrast, inkOn, railLines } from '../../src/domain/railLines';

it('picks badge lettering that reads on every rail line color', () => {
  expect(railLines().length).toBeGreaterThan(5);
  for (const line of railLines()) {
    const ink = inkOn(line.color);
    expect(['#14213d', '#ffffff']).toContain(ink);
    // The better of the two inks, and at least WCAG AA for normal text.
    expect(contrast(ink, line.color)).toBeGreaterThanOrEqual(Math.max(contrast('#14213d', line.color), contrast('#ffffff', line.color)));
    expect(contrast(ink, line.color), line.code).toBeGreaterThanOrEqual(4.5);
  }
});

it('measures contrast the WCAG way', () => {
  expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 5);
  expect(contrast('#ffffff', '#08A652')).toBeLessThan(4.5);
  expect(inkOn('#08A652')).toBe('#14213d');
});
