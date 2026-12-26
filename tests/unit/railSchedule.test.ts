import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MIN_CHANGE_SECAUCUS_MS, parseRailSchedule, railTrips, type RailCall, type RailSchedule, type RailTrip } from '../../src/domain/railSchedule';

const minute = 60_000;
const monday = '20261228', tuesday = '20261229';
const penn = 0, secaucus = 1, home = 2, hoboken = 3;
const at = (time: string, day = '2026-12-28', offset = '-05:00') => Date.parse(`${day}T${time}:00${offset}`);
const call = (station: number, time: number, flags = 0, departure = time): RailCall => [station, time, departure, flags];
const train = (line: string, trainNumber: string, calls: RailCall[], service = 0) => ({
  line, trainNumber, headsign: 'Destination', service, calls,
});
const inbound = (number: string, departs: number, arrives: number) => train('NEC', number, [call(penn, departs), call(secaucus, arrives)]);
const outbound = (number: string, departs: number, arrives: number) => train('PASC', number, [call(secaucus, departs), call(home, arrives)]);
const names = ['New York Penn Station', 'Secaucus Junction', 'Home Station', 'Hoboken'];
const services = [{ id: 'weekday', dates: [monday, tuesday] }];

const fixture = (trips: RailSchedule['trips'], calendars = services, feedStart = monday, feedEnd = tuesday) => ({
  version: 1, source: { name: 'Test Rail', url: 'https://example.test/rail.zip' }, feedStart, feedEnd, sha256: 'a'.repeat(64),
  stations: names.map((name, i) => ({ name, lat: 40, lon: -74, stopIds: i === secaucus ? ['upper', 'lower'] : [String(i)] })),
  services: calendars, trips,
});
const schedule = (trips: RailSchedule['trips'], calendars = services, feedStart = monday, feedEnd = tuesday) =>
  parseRailSchedule(fixture(trips, calendars, feedStart, feedEnd));

type Query = Parameters<typeof railTrips>[1];
const query = (overrides: Partial<Query> = {}): Query => ({ from: penn, to: home, at: at('08:00'), horizonMs: 120 * minute, limit: 10, ...overrides });
function found(s: RailSchedule, overrides: Partial<Query> = {}): RailTrip[] {
  const result = railTrips(s, query(overrides));
  expect(result.state).toBe('ok');
  if (result.state === 'ok') return result.trips;
  throw new Error('Expected a covered rail search');
}
const numbers = (trips: RailTrip[]) => trips.map(trip => trip.legs.map(leg => leg.trainNumber));
const direct = (number: string, departs: number, arrives: number, service = 0) =>
  train('PASC', number, [call(penn, departs), call(home, arrives)], service);

describe('rail trip search', () => {
  it('finds Penn to home and back, with the scheduled arrival and departure on each side of Secaucus', () => {
    const s = schedule([
      train('NEC', '3809', [call(penn, 480), call(secaucus, 490, 0, 492)]),
      train('PASC', '1605', [call(secaucus, 495), call(home, 514)]),
      train('PASC', '1602', [call(home, 480), call(secaucus, 500)]),
      train('NEC', '3806', [call(secaucus, 507), call(penn, 518)]),
    ]);
    expect(found(s)).toEqual([{
      departs: at('08:00'), arrives: at('08:34'),
      legs: [
        { line: 'NEC', trainNumber: '3809', date: monday, headsign: 'Destination', from: penn, to: secaucus, departs: at('08:00'), arrives: at('08:10') },
        { line: 'PASC', trainNumber: '1605', date: monday, headsign: 'Destination', from: secaucus, to: home, departs: at('08:15'), arrives: at('08:34') },
      ],
      change: { station: secaucus, waitMs: MIN_CHANGE_SECAUCUS_MS, tight: false },
    }]);
    expect(numbers(found(s, { from: home, to: penn }))).toEqual([['1602', '3806']]);
  });

  it.each([
    [-1, undefined], [1, undefined], [2, true], [4, true], [5, false], [60, false], [61, undefined],
  ])('offers a %i-minute change only inside the change limits', (wait, tight) => {
    const s = schedule([inbound('first', 480, 490), outbound('last', 490 + wait, 570)]);
    const trips = found(s);
    if (tight === undefined) expect(trips).toEqual([]);
    else expect(trips.map(trip => trip.change)).toEqual([{ station: secaucus, waitMs: wait * minute, tight }]);
  });

  it('picks the latest safe first train for the last train, falling back to the latest tight one', () => {
    const s = schedule([
      inbound('early', 490, 502), inbound('safe', 493, 505), inbound('tight-early', 495, 506), inbound('tight-late', 497, 508),
      outbound('last', 510, 530),
    ]);
    expect(numbers(found(s))).toEqual([['safe', 'last']]);
    expect(numbers(found(s, { at: at('08:14') }))).toEqual([['tight-late', 'last']]);
    expect(found(s, { at: at('08:18') })).toEqual([]);
  });

  it('finds the last train of the night and returns no trains once it leaves', () => {
    const s = schedule([direct('last', 23 * 60 + 5, 23 * 60 + 35)]);
    expect(numbers(found(s, { at: at('23:00'), horizonMs: 20 * minute }))).toEqual([['last']]);
    expect(found(s, { at: at('23:06'), horizonMs: 20 * minute })).toEqual([]);
  });

  it('uses the declared weekday, Saturday, Sunday and holiday service dates', () => {
    const s = schedule([
      direct('weekday', 480, 500, 0), direct('saturday', 480, 501, 1), direct('sunday', 480, 502, 2), direct('holiday', 480, 503, 3),
    ], [
      { id: 'w', dates: ['20261224', monday] }, { id: 'sa', dates: ['20261226'] },
      { id: 'su', dates: ['20261227'] }, { id: 'holiday', dates: ['20261225'] },
    ], '20261224', monday);
    for (const [day, name] of [['24', 'weekday'], ['25', 'holiday'], ['26', 'saturday'], ['27', 'sunday'], ['28', 'weekday']] as const) {
      expect(numbers(found(s, { at: at('08:00', `2026-12-${day}`) }))).toEqual([[name]]);
    }
  });

  it('finds yesterday’s 24:20 train from both sides of midnight and can change to today’s service', () => {
    const overnight = schedule([
      direct('overnight', 1460, 1480),
      inbound('overnight-first', 1462, 1465), { ...outbound('next-day', 30, 45), service: 1 },
    ], [{ id: 'prior', dates: [monday] }, { id: 'next', dates: [tuesday] }]);
    for (const instant of [at('23:50'), at('00:10', '2026-12-29')]) {
      const trips = found(overnight, { at: instant, horizonMs: 40 * minute });
      expect(numbers(trips)).toEqual([['overnight'], ['overnight-first', 'next-day']]);
      expect(trips[0]?.departs).toBe(at('00:20', '2026-12-29'));
      expect(trips[1]?.change?.waitMs).toBe(5 * minute);
    }
  });

  it.each([
    ['20270314', '2027-03-14', '00:30', '-05:00', '01:00', '-05:00', '03:00', '-04:00', 120, 180],
    ['20271107', '2027-11-07', '00:50', '-04:00', '01:00', '-04:00', '01:00', '-05:00', 0, 60],
  ] as const)('keeps GTFS elapsed time through the clock change on %s', (date, day, now, nowOffset, dep, depOffset, arr, arrOffset, a, b) => {
    const s = schedule([direct('clock-change', a, b)], [{ id: 'dst', dates: [date] }], date, date);
    const trips = found(s, { at: at(now, day, nowOffset) });
    expect(trips.map(t => [t.departs, t.arrives])).toEqual([[at(dep, day, depOffset), at(arr, day, arrOffset)]]);
  });

  it('finds spring-forward service that starts before midnight on the prior calendar date', () => {
    const s = schedule([
      direct('saturday', 700, 720), direct('early-sunday', 40, 50, 1),
    ], [{ id: 'sa', dates: ['20270313'] }, { id: 'su', dates: ['20270314'] }], '20270313', '20270314');
    const trips = found(s, { at: at('23:30', '2027-03-13'), horizonMs: 25 * minute });
    expect(trips.map(t => [t.departs, t.arrives])).toEqual([[at('23:40', '2027-03-13'), at('23:50', '2027-03-13')]]);
  });

  it('reports coverage at either end, including when a missing previous service could still matter', () => {
    const s = schedule([direct('today', 480, 500), direct('overnight', 1460, 1480)]);
    expect(numbers(found(s))).toEqual([['today']]);
    expect(numbers(found(s, { at: at('08:00', '2026-12-29') }))).toEqual([['today']]);
    for (const instant of [at('08:00', '2026-12-27'), at('00:10'), at('23:30', '2026-12-29'), at('00:10', '2026-12-30')]) {
      const horizonMs = 60 * minute;
      expect(railTrips(s, query({ at: instant, horizonMs }))).toEqual({ state: 'outside-timetable', from: instant, until: instant + horizonMs });
    }
  });

  it('reports coverage when the change on the last night could be to a train of the next, unlisted day', () => {
    const s = schedule([inbound('late', 1425, 1435), outbound('next day', 10, 40)]);
    const late = { at: at('23:30', '2026-12-29'), horizonMs: 20 * minute };
    expect(railTrips(s, query(late))).toEqual({ state: 'outside-timetable', from: late.at, until: late.at + late.horizonMs });
    expect(numbers(found(s, { ...late, at: at('23:30') }))).toEqual([['late', 'next day']]);
  });

  it('cannot change on a train that skips Secaucus or at a station other than Secaucus', () => {
    const s = schedule([
      train('NEC', 'skips', [call(penn, 480), call(hoboken, 490)]),
      outbound('branch', 500, 540),
      train('PASC', 'from-hoboken', [call(hoboken, 500), call(home, 530)]),
    ]);
    expect(found(s)).toEqual([]);
    expect(numbers(found(s, { from: hoboken }))).toEqual([['from-hoboken']]);
    expect(found(s, { from: home, to: hoboken })).toEqual([]);
  });

  it('respects boarding and alighting restrictions at the endpoints and at a change', () => {
    const s = schedule([
      train('PASC', 'no-pickup', [call(penn, 480, 1), call(home, 510)]),
      train('PASC', 'no-drop-off', [call(penn, 480), call(home, 510, 2)]),
      train('NEC', 'cannot-change', [call(penn, 485), call(secaucus, 495, 2)]),
      inbound('can-change', 490, 499),
      train('PASC', 'cannot-board', [call(secaucus, 505, 1), call(home, 515)]),
      outbound('confirmed', 510, 520),
    ]);
    expect(numbers(found(s))).toEqual([['can-change', 'confirmed']]);
    expect(found(s, { at: at('08:11') })).toEqual([]);
  });

  it('uses the travel direction and the usable occurrence when a train calls at a station twice', () => {
    const s = schedule([train('PASC', 'loop', [
      call(home, 479), call(penn, 480, 1), call(home, 485, 3), call(penn, 490),
      call(home, 497, 2), call(home, 500),
    ])]);
    expect(found(s).map(t => [t.departs, t.arrives])).toEqual([[at('08:10'), at('08:20')]]);
    expect(found(s, { from: home, to: penn })).toEqual([]);
  });

  it('can use a second Secaucus arrival when the first would leave too long a wait', () => {
    const s = schedule([
      train('NEC', 'twice', [call(penn, 480), call(secaucus, 490), call(secaucus, 550)]),
      outbound('last', 555, 580),
    ]);
    expect(found(s).map(trip => trip.change?.waitMs)).toEqual([5 * minute]);
  });

  it('does not suggest changing to the same train number on the same service date', () => {
    const s = schedule([inbound('42', 480, 490), outbound('42', 500, 520)]);
    expect(found(s)).toEqual([]);
  });

  it('replaces a change with an equally good direct train and preserves a safe trip beaten by a tight one', () => {
    const s = schedule([
      inbound('safe', 480, 490), outbound('slow', 495, 600),
      inbound('late-tight', 510, 549), outbound('fast', 551, 570),
    ]);
    expect(numbers(found(s))).toEqual([['late-tight', 'fast'], ['safe', 'slow']]);
    const withDirect = schedule([...s.trips, direct('direct', 480, 600)]);
    expect(numbers(found(withDirect))).toEqual([['late-tight', 'fast'], ['direct']]);
  });

  it('keeps a connecting departure after the horizon when the first train departs inside it', () => {
    const s = schedule([inbound('board-now', 485, 500), outbound('later', 505, 515)]);
    expect(numbers(found(s, { horizonMs: 5 * minute }))).toEqual([['board-now', 'later']]);
    expect(found(s, { horizonMs: 4 * minute })).toEqual([]);
  });

  it('sorts by arrival then later departure, removes dominated trips and limits departures inclusively', () => {
    const s = schedule([
      direct('soon', 480, 495), direct('slow', 489, 510), direct('later', 490, 510), direct('outside', 491, 505),
    ]);
    expect(numbers(found(s, { horizonMs: 10 * minute }))).toEqual([['soon'], ['later']]);
    expect(numbers(found(s, { horizonMs: 10 * minute, limit: 1 }))).toEqual([['soon']]);
  });
});

describe('rail table validation', () => {
  const valid = fixture([direct('42', 480, 500)]);
  it.each([
    ['version', { ...valid, version: 2 }, /version/],
    ['station index', fixture([train('PASC', '42', [call(99, 480), call(penn, 500)])]), /station index/],
    ['service index', fixture([direct('42', 480, 500, 99)]), /service index/],
    ['backward times', fixture([direct('42', 500, 480)]), /times go backward/],
    ['date list', { ...valid, services: [{ id: 'weekday' }] }, /dates/],
    ['invalid date', { ...valid, feedStart: '20261131' }, /feed dates/],
    ['flags', fixture([train('PASC', '42', [call(penn, 480, 4), call(home, 500)])]), /flags/],
    ['line', fixture([train('PATH', '42', [call(penn, 480), call(home, 500)])]), /line/],
    ['coordinate', { ...valid, stations: [{ ...valid.stations[0], lat: 91 }, ...valid.stations.slice(1)] }, /coordinates/],
  ])('rejects a damaged %s field', (_, input, message) => {
    expect(() => parseRailSchedule(input)).toThrow(message);
  });
});

describe('December 28 NJ Transit timetable', () => {
  const real = () => parseRailSchedule(JSON.parse(readFileSync(new URL('../../public/data/rail.json', import.meta.url), 'utf8')));

  it('matches three trains in each direction between Secaucus and Anderson Street', () => {
    const s = real();
    const sec = s.stations.findIndex(station => station.stopIds.includes('38187') && station.stopIds.includes('38174'));
    const anderson = s.stations.findIndex(station => station.name === 'Anderson Street');
    expect(sec).toBeGreaterThanOrEqual(0);
    expect(anderson).toBeGreaterThanOrEqual(0);
    // stop_times.txt physical lines 36855/36858, 37139/37140, 36871/36875 (Secaucus to Anderson Street).
    // Lines 36510/36514, 36528/36532, 36546/36550 (Anderson Street to Secaucus), header is line 1.
    const samples = [
      { from: sec, to: anderson, expected: [['1605', '09:07', '09:24'], ['1651', '09:44', '09:58'], ['1607', '10:08', '10:26']] },
      { from: anderson, to: sec, expected: [['1602', '05:49', '06:09'], ['1604', '06:36', '06:56'], ['1608', '07:14', '07:35']] },
    ] as const;
    for (const { from, to, expected } of samples) {
      expect(found(s, { from, to, at: at(expected[0][1]), limit: 3 }).map(trip => [
        trip.legs[0].trainNumber, trip.departs, trip.arrives,
      ])).toEqual(expected.map(([number, departs, arrives]) => [number, at(departs), at(arrives)]));
    }
    const ny = s.stations.findIndex(station => station.name === 'New York Penn Station');
    const trips = found(s, { from: ny, to: anderson, at: at('08:00'), limit: 1 });
    expect(trips[0]?.change?.station).toBe(sec);
    expect(trips[0]?.arrives).toBe(at('09:24'));
  });

  it('matches the independent count of trips by line with two included GTFS calls on Monday', () => {
    const s = real();
    expect([s.feedStart, s.feedEnd]).toEqual(['20261202', '20270501']);
    const counts: Record<string, number> = {};
    for (const trip of s.trips) {
      if (s.services[trip.service]?.dates.includes(monday)) counts[trip.line] = (counts[trip.line] ?? 0) + 1;
    }
    expect(counts).toEqual({ BNTNM: 34, MNBN: 93, MNBNP: 27, MNE: 44, MNEG: 1, NEC: 120, NJCL: 61, PASC: 40, RARV: 20 });
  });
});
