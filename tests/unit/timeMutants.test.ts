import { expect, it } from 'vitest';
import { serviceTimeToInstant } from '../../src/domain/time';

it.each([
  ['ordinary day', '20260208', 8 * 3600 + 10 * 60 + 37, '2026-02-08T08:10:37-05:00'],
  ['spring-forward gap', '20260308', 2 * 3600 + 10 * 60 + 37, '2026-03-08T03:10:37-04:00'],
  ['fall-back repeated hour', '20261101', 1 * 3600 + 10 * 60 + 37, '2026-11-01T01:10:37-04:00'],
] as const)('preserves printed timetable seconds (%s)', (_day, date, seconds, expected) => {
  expect(serviceTimeToInstant(date, seconds, 'America/New_York', 'wall')).toBe(Date.parse(expected));
});
