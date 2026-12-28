import { expect, it } from 'vitest';
import { noteLive, notLeftYet } from '../../src/domain/notLeft';

const NOW = 1_800_000_000_000, bus = (id: string) => ({ tripInstanceId: id, stopIndex: 2 });
const at = (n: number) => ({ stopIndex: 2, at: NOW + n * 60_000, observedAt: NOW, kind: 'departure' as const });

it('a late bus has not left until the time NJ Transit gives it', () => {
  noteLive(bus('late'), { kind: 'live', boarding: at(12) }, NOW);
  expect(notLeftYet(bus('late'), NOW + 11 * 60_000)).toBe(true);
  expect(notLeftYet(bus('late'), NOW + 12 * 60_000)).toBe(false);
  // The same trip at another stop is another question.
  expect(notLeftYet({ ...bus('late'), stopIndex: 1 }, NOW)).toBe(false);
});

it('a bus NJ Transit reports past the stop has left, even if an earlier check had it still coming', () => {
  noteLive(bus('left'), { kind: 'live', boarding: at(12) }, NOW);
  noteLive(bus('left'), { kind: 'passed' }, NOW + 60_000);
  expect(notLeftYet(bus('left'), NOW + 60_000)).toBe(false);
});

it('a cancelled or stop-skipping bus never left; silence keeps the last word and says nothing new', () => {
  for (const kind of ['cancelled', 'boarding-skipped'] as const) {
    noteLive(bus(kind), { kind }, NOW);
    expect(notLeftYet(bus(kind), NOW + 60_000)).toBe(true);
  }
  noteLive(bus('quiet'), { kind: 'unavailable' }, NOW);
  noteLive(bus('quiet'), undefined, NOW);
  expect(notLeftYet(bus('quiet'), NOW)).toBe(false);
});
