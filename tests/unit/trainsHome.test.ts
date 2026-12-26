import { describe, expect, it, vi } from 'vitest';
import { roadDrives } from '../../src/data/trainsHome';
import { parseRailSchedule } from '../../src/domain/railSchedule';
import { amongRows, homeStations, trainsHome, trainsToNy, type TrainsHome, type TrainsToNy, type LastLeg } from '../../src/domain/trainsHome';
import { eastOf, NEAR, NEXT, PENN, railFixture, SECAUCUS, type FixtureTrain } from '../helpers/railFixture';

const home = { lat: 40.92, lon: -74.03 };
const near = eastOf(home, 1_000), next = eastOf(home, 3_000);
const at = (time: string) => Date.parse(`2026-12-28T${time}:00-05:00`);
const timetable = (trains: FixtureTrain[], b = next) => parseRailSchedule(railFixture(near, b, '20261228', trains));
const numbers = (found: TrainsHome | TrainsToNy) => found.state === 'ok'
  ? found.trains.map(train => [train.legs.map(leg => leg.trainNumber).join('>'), train.station.name]) : found.state;

describe('stations near a rider', () => {
  it('are the nearest two within 8 km, never Penn or Secaucus', () => {
    const any: FixtureTrain[] = [{ number: 'any', calls: [[PENN, 600], [NEAR, 640]] }], schedule = timetable(any);
    expect(homeStations(schedule, home).map(station => station.name)).toEqual(['Near', 'Next']);
    expect(homeStations(schedule, next).map(station => station.name)).toEqual(['Next', 'Near']);
    expect(homeStations(timetable(any, eastOf(home, 8_100)), home).map(station => station.name)).toEqual(['Near']);
    expect(homeStations(schedule, { lat: 40.7503, lon: -73.9927 }).map(station => station.name)).toEqual(['Hoboken']);
  });
});

describe('trains home from the Port Authority', () => {
  const both = (number: string, leaves: number): FixtureTrain => ({ number, calls: [[PENN, leaves], [NEAR, leaves + 40], [NEXT, leaves + 45]] });

  const byCar = (minutes: number): LastLeg => ({ onFoot: false, minutes, metres: minutes * 500 });

  it('leaves time to walk to Penn and lists a train once, at the station nearer home', () => {
    const schedule = timetable([both('early', 1029), both('caught', 1030), both('later', 1060)]);
    expect(numbers(trainsHome(schedule, homeStations(schedule, home), at('17:00')))).toEqual([['caught', 'Near'], ['later', 'Near']]);
  });

  it('puts the first train home first, and keeps to three', () => {
    const schedule = timetable([
      { number: 'slow', calls: [[PENN, 1030], [NEXT, 1100]] }, { number: 'fast', calls: [[PENN, 1040], [NEAR, 1070]] },
      { number: 'third', calls: [[PENN, 1050], [NEAR, 1110]] }, { number: 'fourth', calls: [[PENN, 1060], [NEAR, 1120]] },
    ]);
    expect(numbers(trainsHome(schedule, homeStations(schedule, home), at('17:00')))).toEqual([['fast', 'Near'], ['slow', 'Next'], ['third', 'Near']]);
  });

  it('counts the way from the station before it picks three, so a later train to a nearer station is not lost', () => {
    const schedule = timetable([
      { number: 'n1', calls: [[PENN, 1030], [NEXT, 1070]] }, { number: 'n2', calls: [[PENN, 1031], [NEXT, 1071]] },
      { number: 'n3', calls: [[PENN, 1032], [NEXT, 1072]] }, { number: 'soonest', calls: [[PENN, 1040], [NEAR, 1075]] },
    ]);
    const stations = homeStations(schedule, home), legs = new Map([[stations[0]!.index, byCar(2)], [stations[1]!.index, byCar(15)]]);
    expect(numbers(trainsHome(schedule, stations, at('17:00'), legs))).toEqual([['soonest', 'Near'], ['n1', 'Next'], ['n2', 'Next']]);
    // A station with no way home worked out goes after those that have one.
    expect(numbers(trainsHome(schedule, stations, at('17:00'), new Map([[stations[0]!.index, byCar(60)]])))).toEqual([['soonest', 'Near'], ['n1', 'Next'], ['n2', 'Next']]);
  });

  it('gets off the same train where the rider is home first', () => {
    const schedule = timetable([{ number: 'both', calls: [[PENN, 1030], [NEXT, 1070], [NEAR, 1085]] }]), stations = homeStations(schedule, home);
    const legs = new Map([[stations[0]!.index, byCar(5)], [stations[1]!.index, byCar(10)]]);
    expect(numbers(trainsHome(schedule, stations, at('17:00'), legs))).toEqual([['both', 'Next']]);
    // A station the rider can walk home from beats a car ride from the other one, even a few minutes sooner.
    legs.set(stations[0]!.index, { onFoot: true, minutes: 5, metres: 400 });
    expect(numbers(trainsHome(schedule, stations, at('17:00'), legs))).toEqual([['both', 'Near']]);
  });

  it('says the timetable does not cover the day, which is not the same as no train', () => {
    const schedule = timetable([both('only', 1030)]), stations = homeStations(schedule, home);
    expect(trainsHome(schedule, stations, at('17:00') + 7 * 86_400_000)).toEqual({ state: 'outside-timetable' });
    expect(trainsHome(schedule, stations, at('18:00'))).toEqual({ state: 'none' });
    expect(trainsHome(schedule, [], at('17:00'))).toEqual({ state: 'none' });
  });
});

describe('trains to New York', () => {
  const inbound = (number: string, leaves: number, from = NEAR): FixtureTrain => ({ number, calls: [[from, leaves], [PENN, leaves + 40]] });
  // 181 s rounds up to 4 minutes, plus 2 to park and walk: 6 minutes before the train.
  const drives = [{ seconds: 181, metres: 1_000 }, { seconds: 300, metres: 3_000 }];
  const run = (trains: FixtureTrain[], window: { mode: 'now' | 'leave' | 'arrive'; start: string; end: string }, use: Parameters<typeof trainsToNy>[2] = drives, limit?: number) => {
    const schedule = timetable(trains);
    return trainsToNy(schedule, homeStations(schedule, home), use, { mode: window.mode, start: at(window.start), end: at(window.end) }, limit);
  };
  const morning = { mode: 'now', start: '07:00', end: '08:30' } as const;

  it('leaves time to drive, park and walk to the platform', () => {
    const found = run([inbound('missed', 425), inbound('caught', 426)], morning);
    expect(numbers(found)).toEqual([['caught', 'Near']]);
    expect(found).toMatchObject({ trains: [{ departs: at('07:06'), leaveBy: at('07:00'), arrives: at('07:46') }] });
  });

  it('lists a train that calls at both stations once, where the rider can leave latest', () => {
    const calls = (nextAt: number): FixtureTrain => ({ number: 'both', calls: [[NEXT, nextAt], [NEAR, 440], [PENN, 470]] });
    expect(numbers(run([calls(430)], morning))).toEqual([['both', 'Near']]);
    // Next is 7 minutes from the platform, so 7:20 less 7 beats 7:18 less 6.
    expect(numbers(run([{ number: 'both', calls: [[NEAR, 438], [NEXT, 440], [PENN, 470]] }], morning))).toEqual([['both', 'Next']]);
  });

  it('keeps the last trains that still arrive on time for Arrive by, and the first ones otherwise', () => {
    const trains = [430, 440, 450, 460, 480].map((leaves, i) => inbound(String(i + 1), leaves));
    expect(numbers(run(trains, { ...morning, mode: 'arrive' }))).toEqual([['2', 'Near'], ['3', 'Near'], ['4', 'Near']]);
    expect(numbers(run(trains, morning))).toEqual([['1', 'Near'], ['2', 'Near'], ['3', 'Near']]);
  });

  it('keeps the first to leave for Leave at, the order the screen lists them in', () => {
    const slow: FixtureTrain = { number: 'slow', calls: [[NEXT, 430], [PENN, 540]] };
    const trains = [slow, inbound('fast1', 440), inbound('fast2', 445), inbound('fast3', 450)];
    expect(numbers(run(trains, { mode: 'leave', start: '07:00', end: '11:00' }))).toEqual([['slow', 'Next'], ['fast1', 'Near'], ['fast2', 'Near']]);
    expect(numbers(run(trains, { mode: 'now', start: '07:00', end: '11:00' }))).toEqual([['fast1', 'Near'], ['fast2', 'Near'], ['fast3', 'Near']]);
  });

  it('never offers a station the road map has no drive to', () => {
    expect(numbers(run([inbound('near', 440), inbound('next', 440, NEXT)], morning, [undefined, drives[1]]))).toEqual([['next', 'Next']]);
    expect(run([inbound('near', 440)], morning, [undefined, undefined])).toEqual({ state: 'none' });
  });

  it('counts a change at Secaucus as one trip', () => {
    const trains: FixtureTrain[] = [{ number: 'a', calls: [[NEAR, 440], [SECAUCUS, 460]] }, { number: 'b', line: 'NEC', calls: [[SECAUCUS, 470], [PENN, 480]] }];
    expect(run(trains, morning)).toMatchObject({ state: 'ok', trains: [{ change: { waitMs: 600_000, tight: false }, arrives: at('08:00') }] });
  });
});

it('puts each train before the first row that gets there later, and never reorders the rows', () => {
  const same = (value: number) => value;
  expect(amongRows([10, 30, 20], [25, 5, 40], same, same).map(item => 'row' in item ? item.row : -item.train)).toEqual([-5, 10, -25, 30, 20, -40]);
  expect(amongRows([10], [10], same, same)).toEqual([{ row: 10 }, { train: 10 }]);
  expect(amongRows<number, number>([], [2, 1], same, same)).toEqual([{ train: 1 }, { train: 2 }]);
});

describe('drives worked out on the phone', () => {
  const drive = { seconds: 60, metres: 500 };
  const fake = () => ({ postMessage: vi.fn(), terminate: vi.fn(), onmessage: null, onmessageerror: null, onerror: null }) as unknown as
    Worker & { postMessage: ReturnType<typeof vi.fn>; terminate: ReturnType<typeof vi.fn> };
  const say = (worker: Worker, data: unknown) => worker.onmessage!({ data } as MessageEvent);
  const searches = [{ from: home, stops: [near] }, { from: next, stops: [near, home] }];

  it('answers once every search is back, in the order asked, then closes the worker', () => {
    vi.stubGlobal('location', { href: 'https://example.test/dale/' });
    try {
      const worker = fake(), done = vi.fn();
      roadDrives(searches, done, () => worker);
      expect(worker.postMessage.mock.calls.map(([message]) => message.type)).toEqual(['load', 'drive', 'drive']);
      say(worker, { type: 'drive', id: 1, result: { state: 'outside' } });
      expect(done).not.toHaveBeenCalled();
      say(worker, { type: 'drive', id: 0, result: { state: 'ready', mapDate: '2026-12-26T06:41:58Z', drives: [drive] } });
      expect(done).toHaveBeenCalledExactlyOnceWith([[drive], [undefined, undefined]], '2026-12-26T06:41:58Z');
      expect(worker.terminate).toHaveBeenCalledOnce();
    } finally { vi.unstubAllGlobals(); }
  });

  it('says nothing is known when the map fails, and nothing at all once stopped', () => {
    vi.stubGlobal('location', { href: 'https://example.test/dale/' });
    try {
      const failed = fake(), none = vi.fn();
      roadDrives(searches, none, () => failed);
      say(failed, { type: 'failed' });
      expect(none).toHaveBeenCalledExactlyOnceWith(undefined, undefined);
      expect(failed.terminate).toHaveBeenCalledOnce();
      const stopped = fake(), never = vi.fn();
      roadDrives(searches, never, () => stopped)();
      say(stopped, { type: 'failed' });
      expect(never).not.toHaveBeenCalled();
      expect(stopped.terminate).toHaveBeenCalledOnce();
      const refused = vi.fn();
      roadDrives(searches, refused, () => { throw new Error('No Worker'); });
      expect(refused).toHaveBeenCalledExactlyOnceWith(undefined);
    } finally { vi.unstubAllGlobals(); }
  });
});
