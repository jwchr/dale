import { expect, it } from 'vitest';
import { liveMapStrings } from '../../src/ui/liveMapStrings';

it('gives a followed vehicle\'s report age in seconds, then in whole minutes from two minutes on', () => {
  const en = liveMapStrings.en.picked, es = liveMapStrings.es.picked;
  expect(en('bus', '165', 1, 'NJ Transit')).toBe('Bus 165 · NJ Transit update 1 second ago');
  expect(en('train', 'Pascack Valley Line', 119, 'NJ Transit')).toBe('Train · Pascack Valley Line · NJ Transit update 119 seconds ago');
  expect(en('train', 'Pascack Valley Line', 120, 'NJ Transit')).toBe('Train · Pascack Valley Line · NJ Transit update 2 minutes ago');
  expect(en('train', 'Pascack Valley Line', 299, 'NJ Transit')).toBe('Train · Pascack Valley Line · NJ Transit update 4 minutes ago');
  expect(es('train', 'Pascack Valley Line', 200, 'NJ Transit')).toMatch(/hace 3 minutos$/);
  expect(es('bus', '165', 1, 'NJ Transit')).toMatch(/hace 1 segundo$/);
});
