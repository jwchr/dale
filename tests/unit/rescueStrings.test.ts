import { expect, it } from 'vitest';
import { rescueStrings } from '../../src/ui/rescueStrings';
import { trainsHomeStrings } from '../../src/ui/trainsHomeStrings';

it.each([
  [61, 1, '200 ft', '200 pies'],
  [303, 4, '990 ft', '990 pies'],
  [304, 4, '0.2 mi', '0.2 mi'],
  [410, 6, '0.3 mi', '0.3 mi'],
  [800, 10, '0.5 mi', '0.5 mi'],
])('a walk of %i metres reads in feet or miles', (metres, min, en, es) => {
  const plain = (text: string) => text.replaceAll('\u00a0', ' ');
  expect(plain(trainsHomeStrings.en.onFoot(min, metres))).toBe(`then ${min} min walk to your stop (${en})`);
  expect(plain(trainsHomeStrings.es.onFoot(min, metres))).toBe(`luego ${min} min a pie hasta tu parada (${es})`);
});

it('without a mapped walk no number is shown', () => {
  for (const s of [rescueStrings.en, rescueStrings.es]) {
    expect(s.near('Main St')).not.toMatch(/\d/);
    expect(s.near('Main St') + s.walkNote).not.toMatch(/straight|recta/);
  }
});

it('the list with trains keeps the last bus of the rider’s own line only, and says so', () => {
  expect(trainsHomeStrings.en.intro('10:05 PM', true)).toContain(', plus the last bus listed on your line. Scheduled');
  expect(trainsHomeStrings.es.intro('10:05 PM', true)).toContain(', más el último autobús que aparece en tu línea. Solo');
  expect(trainsHomeStrings.en.intro('10:05 PM', false)).not.toContain('last bus');
});
