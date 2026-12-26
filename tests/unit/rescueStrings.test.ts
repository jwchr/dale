import { expect, it } from 'vitest';
import { rescueStrings } from '../../src/ui/rescueStrings';

it.each([
  [61, 1, '200 ft', '200 pies'],
  [303, 4, '990 ft', '990 pies'],
  [304, 4, '0.2 mi', '0.2 mi'],
  [410, 6, '0.3 mi', '0.3 mi'],
  [800, 10, '0.5 mi', '0.5 mi'],
])('a walk of %i metres reads in feet or miles', (metres, min, en, es) => {
  expect(rescueStrings.en.nearWalk('Main St', min, metres)).toBe(`Gets off at Main St, about ${min} min walk (${en}) to your stop.`);
  expect(rescueStrings.es.nearWalk('Main St', min, metres)).toBe(`Te deja en Main St, a unos ${min} min a pie (${es}) de tu parada.`);
});

it('without a mapped walk no number is shown', () => {
  for (const s of [rescueStrings.en, rescueStrings.es]) {
    expect(s.near('Main St')).not.toMatch(/\d/);
    expect(s.near('Main St') + s.walkNote).not.toMatch(/straight|recta/);
  }
});
