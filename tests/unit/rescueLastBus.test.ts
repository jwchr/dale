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

it.each([
  ['marks the bus before a two-hour gap across 3 AM', 120, 240, ['before@20270514']],
  ['does not mark a gap one minute short of two hours', 121, 240, []],
  ['does not mark a gap ending at 3 AM', 60, 180, []],
  ['does not mark a gap beginning at 3 AM', 180, 300, []],
  ['ignores a gap entirely before 3 AM', 0, 150, []],
] as const)('%s', (_name, before, after, marked) => {
  const ds = schedule();
  ds.trips = [before, after].map((minutes, i) => ({
    id: i ? 'after' : 'before', patternId: 'L1', serviceId: 'overnight',
    times: [0, 10, 20, 30, 40].map(offset => (minutes + offset) * 60),
  }));
  ds.calendars = { overnight: { ...ds.calendars.weekday!, start: '20270514', end: '20270514' } };
  const now = Date.parse('2027-05-14T04:00:00Z'); // Midnight Eastern
  const { options } = rescueOptions(ds, 'PABT', 'D1', now, 'R165', 6, 21_600_000);
  expect(options.filter(o => o.lastOnLine).map(o => o.dep.tripInstanceId)).toEqual(marked);
  expect(options.map(o => o.dep.tripInstanceId)).toEqual(['before@20270514', 'after@20270514']);
});

it('finds the overnight break across either side of the boarding street at the one-minute grace limit', () => {
  const ds = schedule();
  const original = ds.patterns.find(p => p.id === 'L1')!;
  ds.stops = [...ds.stops.map(s => s.id === 'PABT' ? { ...s, twin: 'ACROSS' } : s),
    { ...ds.stops.find(s => s.id === 'PABT')!, id: 'ACROSS', name: 'Across', twin: 'PABT', terminal: undefined }];
  ds.patterns = [...ds.patterns, { ...original, id: 'across', stopIds: ['ACROSS', ...original.stopIds.slice(1)] }];
  ds.trips = [
    { id: 'morning', patternId: 'L1', serviceId: 'weekday', times: [240, 250, 260, 270, 280].map(m => m * 60) },
    { id: 'last', patternId: 'across', serviceId: 'weekday', times: [120, 130, 140, 150, 160].map(m => m * 60) },
  ];
  ds.calendars.weekday = { ...ds.calendars.weekday!, start: '20270514', end: '20270514' };
  const now = Date.parse('2027-05-14T06:01:00Z'); // 2:01 AM Eastern
  expect(rescueOptions(ds, 'PABT', 'D1', now, 'R165').options.filter(o => o.lastOnLine)
    .map(o => [o.dep.tripId, o.boardStopId])).toEqual([['last', 'ACROSS']]);
});

it.each([
  [0, ['last']], [60, []],
])('uses a 20-hour lookahead for the last bus when it leaves %i seconds past that limit', (extra, marked) => {
  const ds = schedule();
  ds.trips = [
    { id: 'last', patternId: 'L1', serviceId: 'friday', times: [0, 600, 1200, 1800, 2400].map(s => 82800 + extra + s) },
    { id: 'follower', patternId: 'L1', serviceId: 'saturday', times: [240, 250, 260, 270, 280].map(m => m * 60) },
  ];
  ds.calendars.friday = { ...ds.calendars.weekday!, start: '20270514', end: '20270514' };
  const now = Date.parse('2027-05-14T07:00:00Z'); // 3 AM Eastern
  expect(rescueOptions(ds, 'PABT', 'D1', now, 'R165').options.filter(o => o.lastOnLine)
    .map(o => o.dep.tripId)).toEqual(marked);
});

it('flags the last trip as unconfirmed only for a printed holiday schedule', () => {
  const ds = schedule();
  ds.calendars = { weekday: { ...ds.calendars.weekday!, days: [true, true, true, true, true, true, true],
    start: '20270702', end: '20270704' } };
  // The 12:30 AM departure is on July 3, using July 2's service. July 3 is a printed holiday date.
  const now = Date.parse('2027-07-03T04:00:00Z');
  const printed = { ...ds, meta: { ...ds.meta, transcribed: { issued: '20261101', documentId: 'test' } } };
  expect(rescueOptions(printed, 'PABT', 'D1', now, 'R165').options.filter(o => o.lastOnLine))
    .toMatchObject([{ lastUnconfirmed: true, dep: { tripInstanceId: 'after-midnight@20270702' } }]);
  expect(rescueOptions(ds, 'PABT', 'D1', now, 'R165').options.find(o => o.lastOnLine)).not.toHaveProperty('lastUnconfirmed');
});

it('marks a single upcoming bus only if the next week has a bus that reaches home', () => {
  const ds = schedule();
  ds.trips = [ds.trips.find(t => t.id === 'evening')!];
  ds.calendars.weekday = { ...ds.calendars.weekday!, days: [false, false, false, false, true, false, false] };
  const now = Date.parse('2027-05-14T23:00:00Z'); // 7 PM Eastern
  expect(rescueOptions(ds, 'PABT', 'D1', now, 'R165').options.filter(o => o.lastOnLine)
    .map(o => o.dep.tripInstanceId)).toEqual(['evening@20270514']);
  const pattern = ds.patterns.find(p => p.id === 'L1')!;
  ds.patterns = [...ds.patterns, { ...pattern, id: 'no-home', noDropOff: [pattern.stopIds.indexOf('D1')] }];
  ds.calendars = {
    weekday: { ...ds.calendars.weekday, end: '20270514' },
    nextWeek: { ...ds.calendars.weekday, start: '20270521', end: '20270521' },
  };
  ds.trips.push({ ...ds.trips[0]!, id: 'wrong-destination', patternId: 'no-home', serviceId: 'nextWeek' });
  expect(rescueOptions({ ...ds }, 'PABT', 'D1', now, 'R165').options.filter(o => o.lastOnLine)).toEqual([]);
});
