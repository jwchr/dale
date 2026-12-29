import { describe, expect, it } from 'vitest';
import type { PathArrival } from '../../src/domain/livePath';
import type { LiveTrainTimes } from '../../src/domain/liveTrainTimes';
import { pathHome, pathToNy, usualPathGap } from '../../src/domain/pathTrips';
import { parseRailSchedule, type RailTrip } from '../../src/domain/railSchedule';
import { homeStations, type LastLeg } from '../../src/domain/trainsHome';
import { trainsHomeStrings } from '../../src/ui/trainsHomeStrings';
import { eastOf, HOBOKEN, NEAR, NEXT, railFixture, SECAUCUS, type FixtureTrain } from '../helpers/railFixture';

const minute = 60_000;
const home = { lat: 40.92, lon: -74.03 };
function makeSchedule(trains: FixtureTrain[]) {
  const schedule = railFixture(eastOf(home, 1_000), eastOf(home, 3_000), '20261228', trains);
  return parseRailSchedule({ ...schedule, feedEnd: '20261229', services: [{ id: 'day', dates: ['20261228', '20261229'] }] });
}
const at = (time: string) => Date.parse(`2026-12-28T${time.length === 5 ? time + ':00' : time}-05:00`);
const drive = { seconds: 181, metres: 1_000 };
const lastLegs = new Map<number, LastLeg>([
  [NEAR, { onFoot: true, minutes: 6, metres: 480 }],
  [NEXT, { onFoot: false, minutes: 15, metres: 3_000 }],
]);
const outbound = (leaves: number, arrives = leaves + 30, number = 'out', to = NEAR): FixtureTrain =>
  ({ number, calls: [[HOBOKEN, leaves], [to, arrives]] });
const inbound = (leaves: number, arrives: number, number = 'in'): FixtureTrain =>
  ({ number, calls: [[NEAR, leaves], [HOBOKEN, arrives]] });
const toHoboken = (expected: string, fields: Partial<PathArrival> = {}): PathArrival => ({
  station: '33S', direction: 'NJ', target: 'HOB', viaHoboken: false, expectedAt: at(expected) / 1_000, at: at('16:58') / 1_000, ...fields,
});
const to33rd = (expected: string, fields: Partial<PathArrival> = {}): PathArrival => ({
  station: 'HOB', direction: 'NY', target: '33S', viaHoboken: false, expectedAt: at(expected) / 1_000, at: at('06:59') / 1_000, ...fields,
});
function getHome(trains: FixtureTrain[], rows: PathArrival[] = [], legs = lastLegs, now = at('17:00'), off?: string) {
  const schedule = makeSchedule(trains);
  return pathHome(schedule, homeStations(schedule, home), legs, now, rows, leg => leg.trainNumber !== off);
}
const timed = (train: RailTrip, arrives: number | undefined = train.arrives, boards = train.departs): LiveTrainTimes => ({
  legs: [], boards, departs: boards, earlyMs: train.departs - boards, arrives, change: undefined, feedAt: null,
});
function getNy(trains: FixtureTrain[], mode: 'now' | 'leave' | 'arrive' = 'now', rows: PathArrival[] = [], end = at('08:30'),
  liveTimes?: Parameters<typeof pathToNy>[5], start = at('07:00'), off?: string) {
  const schedule = makeSchedule(trains);
  return pathToNy(schedule, homeStations(schedule, home), [drive], { mode, start, end, now: at('07:00') }, rows, liveTimes, leg => leg.trainNumber !== off);
}

it('never plans a PATH trip around a train that does not run', () => {
  const evening = [outbound(1_083, 1_110, 'off'), outbound(1_103, 1_130, 'next')], morning = [inbound(445, 460, 'off'), inbound(455, 470, 'next')];
  expect(getHome(evening)?.train.legs[0].trainNumber).toBe('off');
  expect(getHome(evening, [], lastLegs, at('17:00'), 'off')?.train.legs[0].trainNumber).toBe('next');
  expect(getNy(morning)?.train.legs[0].trainNumber).toBe('off');
  expect(getNy(morning, 'now', [], at('08:30'), undefined, at('07:00'), 'off')?.train.legs[0].trainNumber).toBe('next');
});

describe('home by PATH', () => {
  it('catches the rail train with exactly eight minutes to change', () => {
    expect(getHome([outbound(1063)], [toHoboken('17:19')])).toMatchObject({
      leaveBy: at('17:04'), homeAt: at('18:19'),
      path: { kind: 'live', expectedAt: at('17:19'), ride: 16 * minute, at: at('16:58') },
    });
  });

  it('misses the rail train by one second', () => {
    expect(getHome([outbound(1063)], [toHoboken('17:19:01')])).toBeUndefined();
  });

  it('refuses a Journal Square train that skips Hoboken and rows from the wrong station or direction', () => {
    const trains = [outbound(1063)];
    for (const fields of [{ target: 'JSQ' }, { station: '23S' }, { direction: 'NY' }] as const) {
      expect(getHome(trains, [toHoboken('17:19', fields)])).toBeUndefined();
    }
  });

  it('refuses a row one second too soon for the walk', () => {
    expect(getHome([outbound(1063)], [toHoboken('17:14:59')])).toBeUndefined();
    expect(getHome([outbound(1063)], [toHoboken('17:15')])?.leaveBy).toBe(at('17:00'));
  });

  it('gives a via-Hoboken train the longer ride and accepts Journal Square via Hoboken', () => {
    const direct = toHoboken('17:19');
    const via = toHoboken('17:19', { target: 'JSQ', viaHoboken: true });
    expect(getHome([outbound(1067)], [via])).toBeUndefined();
    expect(getHome([outbound(1068)], [via])?.path).toMatchObject({ kind: 'live', ride: 21 * minute });
    expect(getHome([outbound(1068)], [direct])?.path).toMatchObject({ kind: 'live', ride: 16 * minute });
  });

  it('takes the later allowed leave-by, choosing the last live row that makes it', () => {
    const trains = [outbound(1090)];
    expect(getHome(trains, [toHoboken('17:21')])).toMatchObject({
      leaveBy: at('17:16'), path: { kind: 'usual', gap: 10 * minute },
    });
    expect(getHome(trains, [toHoboken('17:47'), toHoboken('17:20'), toHoboken('17:44'), toHoboken('17:40')])).toMatchObject({
      leaveBy: at('17:29'), path: { kind: 'live', expectedAt: at('17:44') },
    });
  });

  it('uses the gap in effect when the rider gets to 33rd Street', () => {
    expect(getHome([outbound(1429)], [], lastLegs, at('22:40'))).toMatchObject({
      leaveBy: at('22:44'), path: { kind: 'usual', gap: 10 * minute },
    });
    expect(getHome([outbound(1449)], [], lastLegs, at('22:50'))).toMatchObject({
      leaveBy: at('22:55'), path: { kind: 'usual', gap: 30 * minute },
    });
  });

  it('drops trips with a rail change', () => {
    expect(getHome([
      { number: 'feeder', calls: [[HOBOKEN, 1090], [SECAUCUS, 1100]] },
      { number: 'onward', calls: [[SECAUCUS, 1110], [NEAR, 1140]] },
    ])).toBeUndefined();
  });

  it('requires a last leg', () => {
    expect(getHome([outbound(1080)], [], new Map())).toBeUndefined();
  });

  it('ranks by the time home with the last leg included', () => {
    const trains = [outbound(1074, 1100, 'far', NEXT), outbound(1080, 1105, 'near')];
    expect(getHome(trains)?.train.legs[0].trainNumber).toBe('near');
  });

  it('breaks equal home times by the later rail departure', () => {
    const trains = [outbound(1080, 1105, 'near'), outbound(1081, 1096, 'tie', NEXT)];
    expect(getHome(trains)?.train.legs[0].trainNumber).toBe('tie');
  });

  it('returns no trip outside the timetable', () => {
    expect(getHome([outbound(60)], [], lastLegs, Date.parse('2026-12-27T23:20:00-05:00'))).toBeUndefined();
  });

  it('ignores an expired row even when its predicted departure would connect', () => {
    const train = outbound(1063);
    expect(getHome([train], [toHoboken('17:19', { at: at('16:55:00') / 1_000 })])?.path.kind).toBe('live');
    expect(getHome([train], [toHoboken('17:19', { at: at('16:54:59') / 1_000 })])).toBeUndefined();
  });
});

describe('usual PATH gap on the New York clock', () => {
  it('crosses 11 PM, midnight and 6 AM in Eastern time', () => {
    expect(['22:59', '23:00', '23:59', '00:00', '05:59', '06:00'].map(time => usualPathGap(at(time)) / minute))
      .toEqual([10, 30, 30, 30, 30, 10]);
  });

  it('uses the new offset after the spring and fall daylight saving changes', () => {
    expect(['2027-03-14T06:59:00Z', '2027-03-14T07:00:00Z', '2027-03-14T09:59:00Z', '2027-03-14T10:00:00Z',
      '2027-11-07T05:59:00Z', '2027-11-07T06:00:00Z', '2027-11-07T10:59:00Z', '2027-11-07T11:00:00Z']
      .map(time => usualPathGap(Date.parse(time)) / minute)).toEqual([30, 30, 30, 10, 30, 30, 30, 10]);
  });
});

describe('New York by PATH', () => {
  const trains = [inbound(426, 451, 'first'), inbound(440, 445, 'soonest'), inbound(454, 461, 'latest'), inbound(469, 480, 'too late')];

  it('leaves time to drive, park and walk, then takes the earliest arrival in Now mode', () => {
    expect(getNy([...trains, inbound(425, 430, 'missed')])).toMatchObject({
      train: { leaveBy: at('07:14'), legs: [{ trainNumber: 'soonest' }] },
      hobokenAt: at('07:25'), arrivalAt: at('08:00'), path: { kind: 'usual', gap: 10 * minute },
    });
  });

  it('takes the earliest arrival in Leave mode after the selected start', () => {
    const candidates = [...trains, inbound(426, 435, 'before window'), inbound(431, 450, 'first to leave')];
    expect(getNy(candidates, 'leave', [], at('08:30'), undefined, at('07:04'))).toMatchObject({
      train: { leaveBy: at('07:14'), legs: [{ trainNumber: 'soonest' }] }, arrivalAt: at('08:00'),
    });
  });

  it('takes the latest leave-by that reaches 33rd Street within the Arrive window', () => {
    expect(getNy(trains, 'arrive', [], at('08:16'))).toMatchObject({
      train: { leaveBy: at('07:28'), legs: [{ trainNumber: 'latest' }] }, arrivalAt: at('08:16'),
    });
  });

  it('breaks equal arrivals by the later leave-by', () => {
    expect(getNy([inbound(430, 450, 'first'), inbound(440, 450, 'second')])?.train.legs[0].trainNumber).toBe('second');
  });

  it('picks the first eligible 33rd Street row at Hoboken, including at the exact transfer time', () => {
    const rows = [
      to33rd('07:45'), to33rd('07:37:59'), to33rd('07:40', { target: 'WTC' }), to33rd('07:39', { station: '23S' }),
      to33rd('07:38', { direction: 'NJ' }), to33rd('07:38'),
    ];
    expect(getNy([inbound(430, 450)], 'now', rows)).toMatchObject({
      arrivalAt: at('07:55'), path: { kind: 'live', expectedAt: at('07:38'), ride: 17 * minute, at: at('06:59') },
    });
  });

  it('uses a late NJ Transit arrival for the connection and keeps the timetable leave-by', () => {
    const trip = getNy([inbound(430, 450)], 'now', [to33rd('07:40'), to33rd('07:45')], at('08:30'), train => timed(train, at('07:36')));
    expect(trip).toMatchObject({
      train: { leaveBy: at('07:04') }, hobokenAt: at('07:36'), arrivalAt: at('08:02'),
      path: { kind: 'live', expectedAt: at('07:45') },
    });
  });

  it('keeps earlier direct trips that live arrivals can make faster', () => {
    const trip = getNy([inbound(430, 450, 'first'), inbound(440, 449, 'second')], 'now', [], at('08:30'),
      train => timed(train, train.legs[0].trainNumber === 'second' ? at('07:50') : undefined));
    expect(trip?.train.legs[0].trainNumber).toBe('first');
  });

  it('leaves sooner for an early train, and drops it once that time has passed', () => {
    const early = (minutes: number) => getNy([inbound(430, 450)], 'now', [], at('08:30'),
      train => timed(train, train.arrives, train.departs - minutes * minute))?.train.leaveBy;
    expect(early(4)).toBe(at('07:00'));
    expect(early(5)).toBeUndefined();
  });

  it('drops a train whose arrival at Hoboken is unknown', () => {
    expect(getNy([inbound(430, 450)], 'now', [], at('08:30'), train => ({ ...timed(train), arrives: undefined }))).toBeUndefined();
  });

  it('judges board age at search time, even for a future Leave window', () => {
    expect(getNy([inbound(435, 450)], 'leave', [to33rd('07:40')], at('08:30'), undefined, at('07:06'))?.path.kind).toBe('live');
    expect(getNy([inbound(435, 450)], 'leave', [to33rd('07:40', { at: at('06:54:59') / 1_000 })],
      at('08:30'), undefined, at('07:06'))?.path.kind).toBe('usual');
  });

  it('drops New York trips with a rail change', () => {
    expect(getNy([
      { number: 'feeder', calls: [[NEAR, 430], [SECAUCUS, 440]] },
      { number: 'onward', calls: [[SECAUCUS, 450], [HOBOKEN, 460]] },
    ])).toBeUndefined();
  });
});

describe('PATH disclosure copy', () => {
  const en = trainsHomeStrings.en, es = trainsHomeStrings.es;
  const plain = (text: string) => text.replaceAll('\u00a0', ' ');

  it('uses the short English summaries and keeps each time together', () => {
    expect(en.path.summary('5:02 PM', en.home('6:41 PM'))).toBe('PATH: leave by 5:02\u00a0PM, home about 6:41\u00a0PM');
    expect(plain(en.path.summary('7:10 AM', en.path.streetAt('8:32 AM')))).toBe('PATH: leave by 7:10 AM, at 33rd St about 8:32 AM');
  });

  it('distinguishes a live English departure and its age from the usual service estimate', () => {
    expect(plain(en.path.live(en.path.hoboken, '5:20 PM', 16))).toBe('PATH to Hoboken at 5:20 PM, about 16 min ride');
    expect(plain(en.path.usual(en.path.hoboken, 10, 21))).toBe('PATH to Hoboken about every 10 min, about 21 min ride');
    expect(plain(en.path.source(2))).toBe('PATH times from the Port Authority, 2 min ago. Ride times are Dale!’s own estimate.');
    expect(en.path.estimate).toBe('PATH times are Dale!’s own estimate, not live (from Dec 17 to 23, 2026).');
  });

  it('localizes the Spanish instructions, live age and estimate and keeps each time together', () => {
    expect(es.path.summary('1:02 p. m.', es.home('6:41 p. m.')))
      .toBe('PATH: sal a más tardar a la 1:02\u00a0p.\u00a0m., en casa cerca de las 6:41\u00a0p.\u00a0m.');
    expect(plain(es.path.walk(15, 0.7))).toBe('15 min a pie de Port Authority a PATH en la calle 33 (0.7 mi)');
    expect(plain(`${es.path.change(8)}, ${es.path.train('7:12 a. m.')}`)).toBe('8+ min para cambiar, el tren sale de Hoboken a las 7:12 a. m.');
    expect(plain(es.path.live(es.path.street, '7:31 a. m.', 17))).toBe('PATH a la calle 33 a las 7:31 a. m., unos 17 min de viaje');
    expect(plain(es.path.usual(es.path.hoboken, 30, 21))).toBe('PATH a Hoboken cada 30 min aproximadamente, unos 21 min de viaje');
    expect(plain(es.path.source(4))).toBe('Horarios de PATH de Port Authority, hace 4 min. Dale! estima los tiempos de viaje.');
    expect(es.path.estimate).toContain('del 17 al 23 de diciembre de 2026');
  });
});
