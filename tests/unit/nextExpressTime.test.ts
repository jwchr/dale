import { describe, expect, it } from 'vitest';
import { farDayLabel, nextExpressTime } from '../../src/ui/nextExpressTime';

const tz = 'America/New_York';
const now = Date.parse('2026-12-12T08:00:00-05:00');

describe('next express time', () => {
  it.each([
    ['2026-12-12T08:40:00-05:00', '8:40 AM · in 40 min', '8:40 a. m. · en 40 min'],
    ['2026-12-12T08:59:50-05:00', '8:59 AM · in 59 min', '8:59 a. m. · en 59 min'],
    ['2026-12-12T09:00:00-05:00', '9:00 AM', '9:00 a. m.'],
    ['2026-12-12T23:50:00-05:00', '11:50 PM', '11:50 p. m.'],
    ['2026-12-13T04:50:00-05:00', 'Tomorrow 4:50 AM', 'Mañana 4:50 a. m.'],
    ['2026-12-14T04:50:00-05:00', 'Mon, Dec 14, 4:50 AM', 'lun, 14 dic, 4:50 a. m.'],
  ])('formats %s in both languages', (at, en, es) => {
    expect(nextExpressTime(Date.parse(at), now, tz, 'en')).toBe(en);
    expect(nextExpressTime(Date.parse(at), now, tz, 'es')).toBe(es);
  });

  it('calls a date tomorrow in the agency zone even across the fall clock change', () => {
    const late = Date.parse('2026-10-31T23:50:00-04:00');
    const nextEvening = Date.parse('2026-11-01T23:45:00-05:00');
    expect(nextExpressTime(nextEvening, late, tz, 'en')).toBe('Tomorrow 11:45 PM');
  });

  it('uses the next local calendar day across a year boundary', () => {
    const late = Date.parse('2026-12-31T23:50:00-05:00');
    const next = Date.parse('2027-01-01T00:10:00-05:00');
    expect(nextExpressTime(next, late, tz, 'es')).toBe('Mañana 12:10 a. m.');
  });
});

describe('far-day countdown tile', () => {
  const late = Date.parse('2026-12-12T23:00:00-05:00');
  it.each([
    ['overnight bus within two hours keeps minutes', late, '2026-12-13T00:30:00-05:00', undefined, undefined],
    ['same-day bus keeps minutes', now, '2026-12-12T20:00:00-05:00', undefined, undefined],
    ['next-day bus says tomorrow', now, '2026-12-13T06:00:00-05:00', 'Tomorrow', 'Mañana'],
    ['two days away shows the weekday', now, '2026-12-14T04:50:00-05:00', 'Mon', 'lun'],
  ])('%s', (_name, from, at, en, es) => {
    expect(farDayLabel(Date.parse(at), from, tz, 'en')).toBe(en);
    expect(farDayLabel(Date.parse(at), from, tz, 'es')).toBe(es);
  });
});
