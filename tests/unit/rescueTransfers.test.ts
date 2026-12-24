import { describe, expect, it } from 'vitest';
import { rescueOptions } from '../../src/domain/rescue';
import { zonedWallTime } from '../../src/domain/time';
import type { Dataset, ServiceCalendar } from '../../src/domain/types';

// Work (A) to Home (H): a late direct 165, or route 99 to Change (C) and route 77 from there.
const build = (opts: { early?: boolean; located?: boolean; noPickupAtChange?: boolean } = {}) => ({
  meta: { demo: false, source: 'test', feedVersion: 'v1', builtAt: '2026-11-01T00:00:00Z', timezone: 'America/New_York', realtime: { provider: 'njt-bus-g2' } },
  routes: [{ id: 'R1', shortName: '165', longName: 'x' }, { id: 'R2', shortName: '99', longName: 'x' }, { id: 'R3', shortName: '77', longName: 'x' }],
  stops: [
    { id: 'A', name: 'Work' }, { id: 'C', name: 'Change' }, { id: 'H', name: 'Home' }, { id: 'Y', name: 'Elsewhere' },
  ].map((s, i) => opts.located === false ? s : { ...s, lat: 40.7 + i * 0.1, lon: -74 }),
  patterns: [
    { id: 'P1', routeId: 'R1', directionId: 1, headsign: 'Home', stopIds: ['A', 'H'] },
    { id: 'P2', routeId: 'R2', directionId: 1, headsign: 'Elsewhere', stopIds: ['A', 'C', 'Y'] },
    { id: 'P3', routeId: 'R3', directionId: 1, headsign: 'Home', stopIds: ['C', 'H'], ...(opts.noPickupAtChange ? { noPickup: [0] } : {}) },
  ],
  trips: [
    { id: 'D1', patternId: 'P1', serviceId: 'ALL', times: opts.early ? [64800, 66000] : [68400, 70800] },
    { id: 'T1', patternId: 'P2', serviceId: 'ALL', times: [64800, 66000, 67000] },
    { id: 'U0', patternId: 'P3', serviceId: 'ALL', times: [66060, 67000] },
    { id: 'U1', patternId: 'P3', serviceId: 'ALL', times: [66600, 67800] },
  ],
  calendars: { ALL: { days: [true, true, true, true, true, true, true], start: '20260101', end: '20271231', added: [], removed: [] } },
}) as unknown as Dataset;
const now = zonedWallTime(2026, 11, 18, 17, 30, 'America/New_York');

describe('rescue with one change of bus', () => {
  it('offers a change at the same stop that gets home before the direct bus, with time to make it', () => {
    const r = rescueOptions(build(), 'A', 'H', now, 'R1');
    expect(r.transfers).toHaveLength(1);
    const x = r.transfers[0]!;
    expect([x.first.dep.tripId, x.changeStopId, x.second.dep.tripId]).toEqual(['T1', 'C', 'U1']);
    expect(x.waitMs).toBe(10 * 60_000); // U0 leaves 1 minute after arrival: too tight to offer
    expect(x.arrives).toBeLessThan(r.options[0]!.arrives);
    expect(r.limitations).toContain('transfers_same_stop_only');
  });
  it('offers no change when a direct bus gets home first', () => {
    expect(rescueOptions(build({ early: true }), 'A', 'H', now, 'R1').transfers).toEqual([]);
  });
  it('offers no change where the second bus does not pick up at the change stop', () => {
    expect(rescueOptions(build({ noPickupAtChange: true }), 'A', 'H', now, 'R1').transfers).toEqual([]);
  });
  it('offers no change without stop locations (printed timetables)', () => {
    const r = rescueOptions(build({ located: false }), 'A', 'H', now, 'R1');
    expect(r.transfers).toEqual([]);
    expect(r.limitations).toContain('no_walking_or_transfers');
  });
  it('offers a change from a slow bus that also reaches home, when the change gets home first', () => {
    const ds = build();
    ds.patterns[1] = { ...ds.patterns[1]!, stopIds: ['A', 'C', 'H'] };
    ds.trips[1] = { ...ds.trips[1]!, times: [64800, 66000, 72000] };
    const x = rescueOptions(ds, 'A', 'H', now, 'R1').transfers;
    expect(x.map((t) => [t.first.dep.tripId, t.second.dep.tripId])).toEqual([['T1', 'U1']]);
  });
  it('finds the second bus on a pattern that passes both twin home stops', () => {
    const ds = build();
    ds.stops = [...ds.stops.map((s) => s.id === 'H' ? { ...s, twin: 'H2' } : s), { id: 'H2', name: 'Home across', lat: 40.95, lon: -74 }];
    ds.patterns[2] = { ...ds.patterns[2]!, stopIds: ['H', 'C', 'H2'] };
    ds.trips[2] = { ...ds.trips[2]!, times: [65000, 66060, 67000] };
    ds.trips[3] = { ...ds.trips[3]!, times: [65500, 66600, 67800] };
    const x = rescueOptions(ds, 'A', 'H', now, 'R1').transfers;
    expect(x.map((t) => [t.second.dep.tripId, t.second.alightStopId])).toEqual([['U1', 'H2']]);
  });
  it('offers no change at a stop with no known location', () => {
    const ds = build();
    ds.stops = ds.stops.map((s) => s.id === 'C' ? { id: 'C', name: 'Change' } : s);
    expect(rescueOptions(ds, 'A', 'H', now, 'R1').transfers).toEqual([]);
  });
});

describe('rescue option ranking and boundaries', () => {
  const across = { id: 'A2', name: 'Work across', lat: 40.701, lon: -74, twin: 'A' };
  function withTwin(ds: Dataset) {
    ds.stops[0] = { ...ds.stops[0]!, twin: across.id };
    ds.stops.push(across);
  }

  it('ranks direct and transfer options by arrival, then by the first departure', () => {
    const ds = build();
    withTwin(ds);
    ds.patterns.push({ ...ds.patterns[0]!, id: 'direct-across', stopIds: ['A2', 'H'] },
      { ...ds.patterns[1]!, id: 'feeder-across', stopIds: ['A2', 'C', 'Y'] });
    ds.trips = [
      { id: 'direct-later-arrival', patternId: 'P1', serviceId: 'ALL', times: [64700, 71700] },
      { id: 'direct-later-departure', patternId: 'P1', serviceId: 'ALL', times: [65500, 70800] },
      { id: 'direct-earlier-departure', patternId: 'direct-across', serviceId: 'ALL', times: [65000, 70800] },
      { id: 'own-feeder', patternId: 'P2', serviceId: 'ALL', times: [64800, 66000, 67000] },
      { id: 'across-feeder', patternId: 'feeder-across', serviceId: 'ALL', times: [64680, 65400, 67000] },
      { id: 'across-connection', patternId: 'P3', serviceId: 'ALL', times: [65700, 67800] },
      { id: 'own-slow', patternId: 'P3', serviceId: 'ALL', times: [66200, 69000] },
      { id: 'own-fast', patternId: 'P3', serviceId: 'ALL', times: [66600, 67800] },
    ];
    const r = rescueOptions(ds, 'A', 'H', now);
    expect(r.options.map(o => [o.dep.tripId, o.acrossFromBoard])).toEqual([
      ['direct-earlier-departure', true], ['direct-later-departure', false], ['direct-later-arrival', false],
    ]);
    expect(r.transfers.map(t => [t.second.dep.tripId, t.first.boardStopId, t.first.acrossFromBoard, t.waitMs])).toEqual([
      ['across-connection', 'A2', true, 300_000],
      ['own-fast', 'A', false, 600_000],
      ['own-slow', 'A', false, 200_000],
    ]);
  });

  it('accepts the 3- and 45-minute transfer limits and rejects adjacent waits outside them', () => {
    const ds = build();
    ds.trips = [ds.trips[0]!, ds.trips[1]!,
      ...[179, 180, 2700, 2701].map(wait => ({
        id: `wait-${wait}`, patternId: 'P3', serviceId: 'ALL', times: [66000 + wait, 66500 + wait],
      })),
    ];
    const { transfers } = rescueOptions(ds, 'A', 'H', now);
    expect(transfers.map(t => [t.second.dep.tripId, t.waitMs])).toEqual([
      ['wait-180', 180_000], ['wait-2700', 2_700_000],
    ]);
  });

  it('offers only connections that arrive strictly before the first direct bus', () => {
    const ds = build();
    ds.trips[0] = { ...ds.trips[0]!, times: [66000, 67800] };
    ds.trips.push(
      { ...ds.trips[3]!, id: 'one-second-faster', times: [66600, 67799] },
      { ...ds.trips[3]!, id: 'one-second-slower', times: [66600, 67801] },
    );
    expect(rescueOptions(ds, 'A', 'H', now).transfers.map(t => t.second.dep.tripId)).toEqual(['one-second-faster']);
  });

  it.each([
    [62939, false], [62940, true], [64800, true], [64801, false],
  ])('applies the same inclusive departure window to direct, nearby and connecting buses at %i seconds', (departs, included) => {
    const ds = build();
    ds.stops.push({ id: 'N', name: 'Near home', lat: 40.901, lon: -74 });
    ds.patterns.push({ ...ds.patterns[0]!, id: 'near', stopIds: ['A', 'N'] });
    ds.trips = [
      { ...ds.trips[0]!, times: [departs, 70800] },
      { ...ds.trips[1]!, times: [departs, 66000, 67000] },
      ds.trips[3]!,
      { id: 'nearby', patternId: 'near', serviceId: 'ALL', times: [departs, 68000] },
    ];
    const r = rescueOptions(ds, 'A', 'H', now, undefined, 6, 1_800_000);
    expect(r.options.map(o => o.dep.tripId)).toEqual(included ? ['D1'] : []);
    expect(r.nearHome.map(o => o.dep.tripId)).toEqual(included ? ['nearby'] : []);
    expect(r.transfers.map(o => o.first.dep.tripId)).toEqual(included ? ['T1'] : []);
  });

  it('finds a connection after midnight at a 45-minute wait', () => {
    const ds = build();
    ds.trips = [
      { ...ds.trips[1]!, times: [84600, 85500, 85800] },
      { ...ds.trips[3]!, times: [1800, 2400] },
    ];
    const late = zonedWallTime(2026, 11, 18, 23, 0, 'America/New_York');
    expect(rescueOptions(ds, 'A', 'H', late).transfers.map(t => [
      t.first.dep.tripInstanceId, t.second.dep.tripInstanceId, t.waitMs,
    ])).toEqual([['T1@20261118', 'U1@20261119', 2_700_000]]);
  });

  it('keeps one connection per second bus, favoring the usual stop and then a shorter wait', () => {
    const ds = build();
    withTwin(ds);
    ds.patterns.push({ ...ds.patterns[1]!, id: 'across', stopIds: ['A2', 'C', 'Y'] });
    ds.trips.push(
      { ...ds.trips[1]!, id: 'shorter', times: [64920, 66120, 67120] },
      { ...ds.trips[1]!, id: 'same-wait', times: [65000, 66120, 67120] },
      { ...ds.trips[1]!, id: 'longer', times: [65100, 66000, 67120] },
      { ...ds.trips[1]!, id: 'across-shortest', patternId: 'across', times: [65200, 66300, 67300] },
    );
    expect(rescueOptions(ds, 'A', 'H', now, 'R1').transfers.map(t => [
      t.first.dep.tripId, t.second.dep.tripId, t.waitMs,
    ])).toEqual([['shorter', 'U1', 480_000]]);
  });

  it('does not change where the first bus prohibits drop-off or after it has already reached home', () => {
    const ds = build();
    ds.patterns[1] = { ...ds.patterns[1]!, noDropOff: [1] };
    expect(rescueOptions(ds, 'A', 'H', now).transfers).toEqual([]);
    ds.patterns[1] = { ...ds.patterns[1]!, noDropOff: [], stopIds: ['A', 'H', 'C', 'Y'] };
    ds.trips[1] = { ...ds.trips[1]!, times: [64800, 65600, 66000, 67000] };
    expect(rescueOptions({ ...ds }, 'A', 'H', now).transfers).toEqual([]);
  });
});

it('ranks nearby stops by arrival and then walking distance, including a stop exactly 800 metres away', () => {
  const ds = build();
  const latitude = (metres: number) => (metres * 180) / (6_371_000 * Math.PI);
  ds.stops[2] = { ...ds.stops[2]!, lat: 0 };
  const distances = [800, 420, 230, 350, 300, 801];
  for (const [i, metres] of distances.entries()) {
    const stopId = `near-${metres}`;
    ds.stops.push({ id: stopId, name: stopId, lat: latitude(metres), lon: -74 });
    ds.patterns.push({ ...ds.patterns[0]!, id: stopId, stopIds: ['A', stopId] });
    ds.trips.push({
      id: stopId, patternId: stopId, serviceId: 'ALL',
      times: [64860 + i * 60, [66000, 67000, 67200, 67000, 67200, 65800][i]!],
    });
  }
  const { nearHome } = rescueOptions(ds, 'A', 'H', now, 'R1');
  expect(nearHome.map(o => [o.alightStopId, o.straightLineM, o.sameLine, o.lastOnLine])).toEqual([
    ['near-800', 800, true, false], ['near-350', 350, true, false],
    ['near-420', 420, true, false], ['near-230', 230, true, false],
  ]);
});

it('lists a trip only once when it reaches home from one boarding stop and passes nearby from its twin', () => {
  const ds = build();
  ds.stops[0] = { ...ds.stops[0]!, twin: 'A2' };
  ds.stops.push(
    { id: 'A2', name: 'Work across', lat: 40.701, lon: -74, twin: 'A' },
    { id: 'N', name: 'Near home', lat: 40.901, lon: -74 },
  );
  ds.patterns[0] = { ...ds.patterns[0]!, stopIds: ['A', 'H', 'A2', 'N'] };
  ds.trips[0] = { ...ds.trips[0]!, times: [64800, 66000, 66600, 67800] };
  const { options, nearHome } = rescueOptions(ds, 'A', 'H', now);
  expect(options.map(o => [o.dep.tripId, o.boardStopId, o.alightStopId])).toEqual([['D1', 'A', 'H']]);
  expect(nearHome).toEqual([]);
});

it('shows whether each leg is on the usual route and whether its arrival time is estimated', () => {
  const ds = build();
  ds.trips[1] = { ...ds.trips[1]!, estimated: [1] };
  const { transfers } = rescueOptions(ds, 'A', 'H', now, 'R2');
  expect(transfers).toHaveLength(1);
  expect(transfers[0]).toMatchObject({
    first: { sameLine: true, acrossFromHome: false, lastOnLine: false, arrivesEstimated: true },
    second: { sameLine: false, acrossFromBoard: false, lastOnLine: false, arrivesEstimated: false },
  });
});

it('never offers a change after boarding somewhere with no known location', () => {
  const ds = build();
  ds.stops[0] = { id: 'A', name: 'Work' };
  expect(rescueOptions(ds, 'A', 'H', now).transfers).toEqual([]);
});

it('does not splice two legs of the same trip into a connection', () => {
  const ds = build();
  ds.stops[2] = { ...ds.stops[2]!, terminal: 'PABT' };
  ds.stops.push({ id: 'H2', name: 'Terminal next platform', terminal: 'PABT' });
  ds.patterns[0] = { ...ds.patterns[0]!, stopIds: ['A', 'C', 'H', 'H2'] };
  ds.trips = [{ ...ds.trips[0]!, times: [64800, 66000, 66600, 70800] }];
  expect(rescueOptions(ds, 'A', 'H', now).transfers).toEqual([]);
});

it('uses the rider’s own stop when a direct or nearby bus serves both sides', () => {
  const ds = build();
  ds.stops[0] = { ...ds.stops[0]!, twin: 'A2' };
  ds.stops.push(
    { id: 'A2', name: 'Work across', lat: 40.701, lon: -74, twin: 'A' },
    { id: 'N', name: 'Near home', lat: 40.901, lon: -74 },
  );
  ds.patterns[0] = { ...ds.patterns[0]!, stopIds: ['A', 'A2', 'H'] };
  ds.patterns.push({ ...ds.patterns[0], id: 'near', stopIds: ['A', 'A2', 'N'] });
  ds.trips = [
    { ...ds.trips[0]!, times: [64800, 64920, 66000] },
    { ...ds.trips[0]!, id: 'nearby', patternId: 'near', times: [66600, 66720, 67800] },
  ];
  const { options, nearHome } = rescueOptions(ds, 'A', 'H', now, 'R1');
  expect(options.map(o => [o.dep.tripId, o.boardStopId, o.acrossFromBoard])).toEqual([['D1', 'A', false]]);
  expect(nearHome.map(o => [o.dep.tripId, o.boardStopId, o.acrossFromBoard])).toEqual([['nearby', 'A', false]]);
});

it('keeps the shorter connection even when both feeder buses board across the street', () => {
  const ds = build();
  ds.stops[0] = { ...ds.stops[0]!, twin: 'A2' };
  ds.stops.push({ id: 'A2', name: 'Work across', lat: 40.701, lon: -74, twin: 'A' });
  ds.patterns[1] = { ...ds.patterns[1]!, stopIds: ['A2', 'C', 'Y'] };
  ds.trips.splice(2, 1, { ...ds.trips[1]!, id: 'longer', times: [65000, 65500, 67000] });
  expect(rescueOptions(ds, 'A', 'H', now).transfers.map(t => [t.first.dep.tripId, t.first.boardStopId, t.waitMs]))
    .toEqual([['T1', 'A2', 600_000]]);
});

it('does not infer a change from a feeder bus without a scheduled call at the transfer stop', () => {
  const ds = build();
  const times = [64800, 66000, 67000];
  delete times[1];
  ds.trips[1] = { ...ds.trips[1]!, times };
  ds.trips[3] = { ...ds.trips[3]!, times: [180, 600] };
  expect(rescueOptions(ds, 'A', 'H', now).transfers).toEqual([]);
});

it('can change after boarding a feeder that previously passed the home stop', () => {
  const ds = build();
  ds.patterns[1] = { ...ds.patterns[1]!, stopIds: ['H', 'A', 'C', 'Y'] };
  ds.trips[1] = { ...ds.trips[1]!, times: [64000, 64800, 66000, 67000] };
  expect(rescueOptions(ds, 'A', 'H', now).transfers.map(t => [t.first.dep.tripId, t.second.dep.tripId]))
    .toEqual([['T1', 'U1']]);
});

it('never offers the boarding stop as a drop-off and keeps the first of two equally close calls', () => {
  const ds = build();
  ds.stops[0] = { ...ds.stops[0]!, lat: 40.9001 };
  ds.stops.push(
    { id: 'N1', name: 'Near home first', lat: 40.901, lon: -74 },
    { id: 'N2', name: 'Near home second', lat: 40.901, lon: -74 },
  );
  ds.patterns[1] = { ...ds.patterns[1]!, stopIds: ['A', 'N1', 'N2'] };
  const { nearHome } = rescueOptions(ds, 'A', 'H', now, 'R1');
  expect(nearHome.map(o => [o.dep.tripId, o.boardStopId, o.alightStopId, o.sameLine]))
    .toEqual([['T1', 'A', 'N1', false]]);
});

it('reports which routes were searched and why results are limited or unavailable', () => {
  const ds = build();
  ds.routes.push({ ...ds.routes[0]!, id: 'duplicate' });
  const loading = rescueOptions(ds, 'A', 'H', now, undefined, 6, undefined, { state: 'loading' });
  expect(loading.routesSearched).toEqual(['77', '99', '165']);
  expect(loading.limitations).toEqual([
    'schedule_only', 'routes_in_data_only', 'transfers_same_stop_only', 'walk_straight_line_only', 'wider_routes_loading',
  ]);
  const printedDemo = { ...ds, meta: { ...ds.meta, demo: true, transcribed: { issued: '20261101', documentId: 'test' } } };
  const missing = rescueOptions(printedDemo, 'A', 'unknown', now, undefined, 6, undefined, { state: 'missing', reason: 'offline' });
  expect(missing).toMatchObject({ options: [], nearHome: [], transfers: [], widerMissing: 'offline' });
  expect(missing.limitations).toEqual([
    'schedule_only', 'routes_in_data_only', 'no_walking_or_transfers', 'printed_timepoints_only', 'demo_schedule', 'wider_routes_missing',
  ]);
});

describe('rescue timing fixes found by mutation tests', () => {
  it('counts the change wait from when the first bus arrives, not when it leaves again', () => {
    const ds = build();
    // The feeder arrives at the change stop at 6:20 PM and waits there until 6:28:20 PM.
    ds.trips = [ds.trips[0]!, { ...ds.trips[1]!, times: [64800, 66500, 67000], arrivals: [64800, 66000, 67000] }, ds.trips[3]!];
    const { transfers } = rescueOptions(ds, 'A', 'H', now, 'R1');
    expect(transfers.map(t => [t.first.dep.tripId, t.second.dep.tripId, t.waitMs])).toEqual([['T1', 'U1', 600_000]]);
    expect(transfers[0]!.first.arrives).toBe(zonedWallTime(2026, 11, 18, 18, 20, 'America/New_York'));
  });

  it('gets home by the scheduled arrival time where NJ Transit gives one', () => {
    const ds = build();
    ds.trips[0] = { ...ds.trips[0]!, arrivals: [68400, 70500] };
    const [direct] = rescueOptions(ds, 'A', 'H', now, 'R1').options;
    expect(direct!.arrives).toBe(zonedWallTime(2026, 11, 18, 19, 35, 'America/New_York'));
  });

  it.each([
    [0, true], [30_000, true], [31_000, false],
  ])('keeps a bus that left at 11:59:30 PM for one minute after it left (%i ms after midnight)', (afterMidnight, listed) => {
    const ds = build();
    ds.trips = [{ ...ds.trips[0]!, times: [86370, 87600] }];
    const midnight = zonedWallTime(2026, 11, 19, 0, 0, 'America/New_York');
    expect(rescueOptions(ds, 'A', 'H', midnight + afterMidnight, 'R1').options.map(o => o.dep.tripId)).toEqual(listed ? ['D1'] : []);
  });

  it('searches the grace-minute list and tomorrow for a change of bus just after midnight (Neon on #533)', () => {
    const ds = build();
    ds.trips = [
      // Leaves work at 11:59:30 PM, reaches the change stop at 12:10 AM; the second bus leaves at 12:15 AM.
      { ...ds.trips[1]!, id: 'late-feeder', serviceId: 'NOV18', times: [86370, 87000, 87300] },
      { ...ds.trips[3]!, id: 'after-midnight', serviceId: 'NOV18', times: [87300, 87900] },
      // Leaves at 1:00 AM the next night (November 20), on tomorrow's list.
      { ...ds.trips[1]!, id: 'next-night-feeder', serviceId: 'NOV19', times: [90000, 90600, 91000] },
      { ...ds.trips[3]!, id: 'next-night-second', serviceId: 'NOV19', times: [90900, 91500] },
    ];
    const once = (date: string): ServiceCalendar => ({ days: [false, false, false, false, false, false, false], start: '20260101', end: '20271231', added: [date], removed: [] });
    ds.calendars = { ...ds.calendars, NOV18: once('20261118'), NOV19: once('20261119') };
    const midnight = zonedWallTime(2026, 11, 19, 0, 0, 'America/New_York');
    const pairs = rescueOptions(ds, 'A', 'H', midnight + 10_000, undefined, 6, 26 * 3_600_000).transfers
      .map(t => [t.first.dep.tripId, t.first.dep.serviceDate, t.second.dep.tripId]);
    expect(pairs).toEqual([['late-feeder', '20261118', 'after-midnight'], ['next-night-feeder', '20261119', 'next-night-second']]);
  });
});
