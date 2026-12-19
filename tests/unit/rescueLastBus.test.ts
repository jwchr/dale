import { expect, it } from 'vitest';
import { demoDataset } from '../../src/data/demo';
import { rescueOptions } from '../../src/domain/rescue';
import type { Dataset, Trip } from '../../src/domain/types';

function schedule(): Dataset {
  const trip = (id: string, minutes: number, patternId = 'L1', serviceId = 'weekday'): Trip => ({
    id, patternId, serviceId, times: (patternId === 'L1' ? [0, 10, 20, 30, 40] : [0, 10, 20]).map(offset => (minutes + offset) * 60),
  });
  return {
    ...demoDataset,
    trips: [trip('evening', 22 * 60), trip('after-midnight', 24 * 60 + 30), trip('morning', 5 * 60 + 30),
      ...Array.from({ length: 6 }, (_, i) => trip('express-' + i, 15 + i, 'X1', 'saturday'))],
    calendars: {
      weekday: { days: [true, true, true, true, true, false, false], start: '20270501', end: '20270531', added: [], removed: [] },
      saturday: { days: [false, false, false, false, false, true, false], start: '20270501', end: '20270531', added: [], removed: [] },
    },
  };
}

it('marks the 12:30 AM last bus after Thursday evening service', () => {
  const { options } = rescueOptions(schedule(), 'PABT', 'D1', Date.parse('2027-05-14T03:50:00Z'), 'R165');
  expect(options.filter(o => o.lastOnLine).map(o => o.dep.tripInstanceId)).toEqual(['after-midnight@20270513']);
});

it('keeps Friday’s 12:30 AM last bus after the six earlier options when service resumes Monday', () => {
  const { options } = rescueOptions(schedule(), 'PABT', 'D1', Date.parse('2027-05-15T04:10:00Z'), 'R165');
  expect(options).toHaveLength(7);
  expect(options.at(-1)).toMatchObject({ lastOnLine: true, dep: { tripInstanceId: 'after-midnight@20270514', departs: Date.parse('2027-05-15T04:30:00Z') } });
});

it('looks seven days out for the follower and leaves the last bus unmarked if no follower is known', () => {
  const ds = schedule();
  const weekday = ds.calendars.weekday!;
  weekday.days = [false, false, false, false, true, false, false];
  weekday.removed = ['20270521'];
  const now = Date.parse('2027-05-14T23:00:00Z'); // Friday 7 PM Eastern
  expect(rescueOptions(ds, 'PABT', 'D1', now, 'R165').options.filter(o => o.lastOnLine)).toEqual([]);
  weekday.removed = [];
  expect(rescueOptions(ds, 'PABT', 'D1', now, 'R165').options.filter(o => o.lastOnLine).map(o => o.dep.tripInstanceId))
    .toEqual(['after-midnight@20270514']);
});
