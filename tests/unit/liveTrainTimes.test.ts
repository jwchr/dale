import { expect, it, vi } from 'vitest';
import { createLiveTrainsLoader, type LiveTrainsSnapshot } from '../../src/data/liveTrains';
import { arrivesInTime, legOff, liveTrainTimes, placingArrival, trainDelay, trainsShown, tripOff } from '../../src/domain/liveTrainTimes';
import { LIVE_TRAINS_SOURCE, readTrainMarks, trainMarks, trainNumber, type LiveTrain, type LiveTrainStop } from '../../src/domain/liveTrains';
import { parseRailSchedule, railTrips, type RailSchedule } from '../../src/domain/railSchedule';
import { NEAR, PENN, railFixture, SECAUCUS, type FixtureTrain } from '../helpers/railFixture';

const date = '20261228', nextDate = '20261229';
const feedAt = Date.parse('2026-12-28T12:50:00Z'); // 7:50 AM Eastern
const minute = 60_000;
const direct: FixtureTrain = { number: '91', calls: [[PENN, 480], [NEAR, 510]] };
const connection: FixtureTrain[] = [
  { number: '91', line: 'NEC', calls: [[PENN, 480], [SECAUCUS, 490]] },
  { number: '92', calls: [[SECAUCUS, 496], [NEAR, 520]] },
];

function schedule(...trains: FixtureTrain[]) {
  const point = { lat: 40, lon: -74 };
  return parseRailSchedule(railFixture(point, point, date, trains));
}

function trip(s: RailSchedule, at = feedAt) {
  const found = railTrips(s, { from: PENN, to: NEAR, at, horizonMs: 60 * minute, limit: 1 });
  if (found.state !== 'ok' || !found.trips[0]) throw new Error('Expected a timetable trip');
  return found.trips[0];
}

const live = (s: readonly LiveTrainStop[], n = '91', d = date): LiveTrain => ({ n, d, s });
const snapshot = (...trains: LiveTrain[]): LiveTrainsSnapshot => ({
  state: 'live', feedAt, marks: trainMarks(trains), train: (number, day) => trains.find(item => item.n === trainNumber(number) && item.d === day),
});

it.each([
  [179, 'late', 2], [-119, 'early', 2], [59, 'onTime', 0], [60, 'late', 1], [-59, 'onTime', 0], [-60, 'early', 1],
])('labels a departure delay of %i seconds as %s with %i whole minutes', (delay, status, minutes) => {
  const s = schedule(direct), planned = trip(s);
  const at = planned.departs + delay * 1_000;
  const times = liveTrainTimes(planned, s.stations, snapshot(live([['penn', (at - feedAt) / 1_000, delay]])));
  // Under a minute off reads "On time" next to the timetable clock, so totals count from that clock too.
  expect(times.departs).toBe(status === 'onTime' ? planned.departs : at);
  expect(times.boards).toBe(status === 'early' ? at : planned.departs);
  expect(times.earlyMs).toBe(status === 'early' ? -delay * 1_000 : 0);
  expect(trainDelay(times.legs[0]?.departure, planned.departs)).toEqual({ status, minutes });
});

it('calls a train leaving at its timetable time on time, though NJ Transit reports it a minute early', () => {
  const s = schedule(direct), planned = trip(s);
  const times = liveTrainTimes(planned, s.stations, snapshot(live([['penn', 600, -60]])));
  expect(trainDelay(times.legs[0]?.departure, planned.departs)).toEqual({ status: 'onTime', minutes: 0 });
});

it('keeps the unknown boarding stop scheduled even with a live arrival', () => {
  const s = schedule(direct), planned = trip(s);
  const times = liveTrainTimes(planned, s.stations, snapshot(live([['hoboken', 720, 120], ['near', 2_580, 180]])));
  expect(times.departs).toBe(planned.departs);
  expect(trainDelay(times.legs[0]?.departure, planned.departs)).toBeUndefined();
  expect(times.arrives).toBe(planned.arrives + 3 * minute);
  expect(times.feedAt).toBe(feedAt);
});

it('carries a late departure to an arrival NJ Transit gives no time for', () => {
  const s = schedule(direct), planned = trip(s);
  const times = liveTrainTimes(planned, s.stations, snapshot(live([['penn', 720, 120], ['near', null, null]])));
  expect(times.departs).toBe(planned.departs + 2 * minute);
  expect(times.arrives).toBe(planned.arrives + 2 * minute);
});

it('works out how late a train is from its time when NJ Transit gives no delay', () => {
  const s = schedule(direct), planned = trip(s);
  const times = liveTrainTimes(planned, s.stations, snapshot(live([['penn', 720, null], ['near', null, 120]])));
  expect(times.departs).toBe(planned.departs + 2 * minute);
  expect(trainDelay(times.legs[0]?.departure, planned.departs)).toEqual({ status: 'late', minutes: 2 });
  expect(times.arrives).toBe(planned.arrives + 2 * minute);
});

it('uses the timetable and hides the source age when the train is missing', () => {
  const s = schedule(direct), planned = trip(s);
  const times = liveTrainTimes(planned, s.stations, snapshot(live([['penn', 720, 120]], '92')));
  expect(times).toMatchObject({ departs: planned.departs, arrives: planned.arrives, feedAt: null });
});

it('ignores the same train number on the wrong service date', () => {
  const s = schedule(direct), planned = trip(s);
  const times = liveTrainTimes(planned, s.stations, snapshot(live([['penn', 720, 120]], '91', nextDate)));
  expect(times.legs[0]?.departure).toBeUndefined();
  expect(times.feedAt).toBeNull();
});

it('matches a timetable train with leading zeros via the loader', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(feedAt);
  const s = schedule({ ...direct, number: '00091' }), planned = trip(s);
  const listener = vi.fn<(reading: LiveTrainsSnapshot) => void>();
  const stop = createLiveTrainsLoader('https://test-worker.invalid', undefined, async () => Response.json({
    v: 1, source: LIVE_TRAINS_SOURCE, receivedAt: feedAt, feedAt, state: 'live', trains: [live([['penn', 720, 120]])],
  }))(listener);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(liveTrainTimes(planned, s.stations, listener.mock.lastCall?.[0]).departs).toBe(planned.departs + 2 * minute);
  } finally {
    stop();
    vi.useRealTimers();
  }
});

it('matches the upper and lower Secaucus stop IDs to their respective legs', () => {
  const s = schedule(...connection), planned = trip(s);
  const reading = snapshot(live([['upper', 1_320, 120]]), live([['lower', 1_620, 60]], '92'));
  const times = liveTrainTimes(planned, s.stations, reading);
  expect(times.legs[1]?.departure).toBe(feedAt + 27 * minute);
  expect(times.change).toMatchObject({ waitMs: 5 * minute, tight: false });
});

it('picks the repeated stop whose live time minus delay is closest to the timetable', () => {
  const s = schedule(direct), planned = trip(s);
  const reading = snapshot(live([['penn', 660, 0], ['penn', 780, 180]]));
  expect(liveTrainTimes(planned, s.stations, reading).departs).toBe(planned.departs + 3 * minute);
});

it.each([
  [120, 4, true, false], [240, 2, true, false], [300, 1, true, true], [420, -1, true, true],
])('uses a first train %i seconds late to give a %i-minute wait when the second has no reading', (delay, wait, tight, missed) => {
  const s = schedule(...connection), planned = trip(s);
  const times = liveTrainTimes(planned, s.stations, snapshot(live([['upper', 1_200 + delay, delay]])));
  expect(times.change).toEqual({ waitMs: wait * minute, tight, missed });
});

it('a late second train can save a connection the rider would have missed', () => {
  const s = schedule(...connection), planned = trip(s);
  const reading = snapshot(live([['upper', 1_620, 420]]), live([['lower', 1_800, 240], ['near', 3_300, 300]], '92'));
  const times = liveTrainTimes(planned, s.stations, reading);
  expect(times.change).toEqual({ waitMs: 3 * minute, tight: true, missed: false });
  expect(times.arrives).toBe(planned.arrives + 5 * minute);
});

it.each([
  [-180, 3, true, false], [-300, 1, true, true], [120, 8, false, false],
])('uses a second train %i seconds off to give a %i-minute wait when the first has no reading', (delay, wait, tight, missed) => {
  const s = schedule(...connection), planned = trip(s);
  const times = liveTrainTimes(planned, s.stations, snapshot(live([['lower', 1_560 + delay, delay]], '92')));
  expect(times.change).toEqual({ waitMs: wait * minute, tight, missed });
  expect(times.arrives).toBe(missed ? undefined : planned.arrives + Math.max(0, delay) * 1_000);
});

it.each([[-180, 0], [59, 0], [120, 2], [1_800, 30]])('with no live arrival, a departure %i seconds late arrives %i minutes late', (delay, late) => {
  const s = schedule(direct), planned = trip(s);
  const times = liveTrainTimes(planned, s.stations, snapshot(live([['penn', 600 + delay, delay], ['near', null, null]])));
  expect(times.arrives).toBe(planned.arrives + late * minute);
});

it.each([
  [600, 6, false], [1_200, -4, true],
])('a first train leaving %i seconds late, with no live time for the change, gives a %i-minute wait', (delay, wait, missed) => {
  const s = schedule({ ...connection[0]!, calls: [[PENN, 480], [SECAUCUS, 490]] }, { number: '92', calls: [[SECAUCUS, 506], [NEAR, 530]] }), planned = trip(s);
  const times = liveTrainTimes(planned, s.stations, snapshot(live([['penn', 600 + delay, delay], ['upper', null, null]])));
  expect(times.change).toMatchObject({ waitMs: wait * minute, missed });
  expect(times.arrives).toBe(missed ? undefined : planned.arrives);
});

it('a late second train arrives late too, never before it leaves the change', () => {
  const s = schedule(...connection), planned = trip(s);
  const times = liveTrainTimes(planned, s.stations, snapshot(live([['lower', 1_560 + 1_800, 1_800], ['near', null, null]], '92')));
  expect(times.arrives).toBe(planned.arrives + 30 * minute);
});

it('ignores a live arrival no later than its own departure', () => {
  const s = schedule(direct), planned = trip(s);
  const times = liveTrainTimes(planned, s.stations, snapshot(live([['penn', 2_460, 1_860], ['near', 2_400, 0]])));
  expect(times.arrives).toBe(planned.arrives + 31 * minute);
});

it('shows the second train at its timetable minute while it is under a minute off', () => {
  const s = schedule(...connection), planned = trip(s);
  const times = (off: number) => liveTrainTimes(planned, s.stations, snapshot(live([['lower', 1_560 + off, off]], '92')));
  expect(times(-30).legs[1]?.departs).toBe(planned.legs[1]!.departs);
  expect(times(-60).legs[1]?.departs).toBe(planned.legs[1]!.departs - minute);
});

const marks = (...trains: LiveTrain[]) => readTrainMarks(trainMarks(trains));

it('says which train of a trip is cancelled, by number and service date', () => {
  const s = schedule(...connection), planned = trip(s), cancelled = (n: string, d = date): LiveTrain => ({ n, d, s: [], x: true });
  expect(tripOff(planned, s.stations, marks(live([['penn', 720, 120]])))).toBeUndefined();
  expect(tripOff(planned, s.stations, marks(cancelled('91')))).toEqual({ kind: 'cancelled', leg: 0 });
  expect(tripOff(planned, s.stations, marks(cancelled('92')))).toEqual({ kind: 'cancelled', leg: 1 });
  expect(tripOff(planned, s.stations, marks(cancelled('91', nextDate), cancelled('93')))).toBeUndefined();
});

it('counts a skipped stop only where the rider gets on or off, and not when the train also calls there', () => {
  const s = schedule(...connection), planned = trip(s), off = (stops: readonly LiveTrainStop[]) => legOff(planned.legs[0], s.stations, marks(live(stops)));
  expect(off([['penn', null, null, true], ['upper', 1_200, 0]])).toEqual({ kind: 'skips', station: PENN });
  expect(off([['penn', 600, 0], ['upper', null, null, true]])).toEqual({ kind: 'skips', station: SECAUCUS });
  expect(off([['penn', 600, 0], ['hoboken', null, null, true], ['upper', 1_200, 0]])).toBeUndefined();
  expect(off([['penn', 600, 0], ['upper', null, null, true], ['lower', 1_200, 0]])).toBeUndefined();
  // Not worked out yet, or not listed, is not skipped.
  expect(off([['penn', null, null], ['near', null, null, true]])).toBeUndefined();
});

it('keeps the same marks while only times change, whatever order the trains come in', () => {
  const skips = (seconds: number) => live([['penn', seconds, 0], ['near', null, null, true]], '92'), cancelled: LiveTrain = { n: '91', d: date, s: [], x: true };
  expect(trainMarks([skips(600), live([['penn', 5, 5]], '7'), cancelled])).toBe(trainMarks([cancelled, skips(630)]));
  expect(trainMarks([live([['penn', null, null]])])).toBe('');
});

it('finds the next best trip when a train does not run', () => {
  const s = schedule(direct, ...connection.map(train => ({ ...train, number: `${Number(train.number) + 100}`, calls: train.calls.map(([at, m]) => [at, m + 4] as [number, number]) })));
  const search = (off?: string) => {
    const found = railTrips(s, { from: PENN, to: NEAR, at: feedAt, horizonMs: 60 * minute, limit: 3, runs: leg => leg.trainNumber !== off });
    return found.state === 'ok' ? found.trips.map(({ legs }) => legs.map(leg => leg.trainNumber).join('>')) : [];
  };
  expect(search()).toEqual(['91', '191>192']);
  expect(search('91')).toEqual(['191>192']);
  expect(search('192')).toEqual(['91']);
});

it('uses the timetable after a reading expires even if the snapshot retains the train', () => {
  const s = schedule(direct), planned = trip(s);
  const expired = { ...snapshot(live([['penn', 720, 120]])), state: 'unavailable' as const };
  const times = liveTrainTimes(planned, s.stations, expired);
  expect(times).toMatchObject({ departs: planned.departs, arrives: planned.arrives, feedAt: null });
});

it('accepts a time exactly six hours away and rejects one a second past the limit', () => {
  const s = schedule(direct), planned = trip(s), limit = 6 * 60 * 60;
  const reading = snapshot(live([['penn', 600 + limit, limit], ['near', 2_400 - limit - 1, -limit - 1]]));
  const times = liveTrainTimes(planned, s.stations, reading);
  expect(times.departs).toBe(planned.departs + limit * 1_000);
  expect(times.arrives).toBe(planned.arrives + limit * 1_000); // The rejected arrival is not used.
});

it('matches a departure after midnight to the prior service date', () => {
  const overnight = schedule({ ...direct, calls: [[PENN, 1_460], [NEAR, 1_480]] });
  const s = parseRailSchedule({ ...overnight, feedEnd: nextDate, services: [{ id: 'daily', dates: [date, nextDate] }] });
  const clock = Date.parse('2026-12-29T05:10:00Z'), planned = trip(s, clock);
  const reading = { ...snapshot(live([['penn', 780, 180]]), live([['penn', 900, 300]], '91', nextDate)), feedAt: clock };
  expect(planned.legs[0].date).toBe(date);
  expect(liveTrainTimes(planned, s.stations, reading).departs).toBe(Date.parse('2026-12-29T05:23:00Z'));
});

it('places a train by its arrival at the minute search until it falls behind or catches up', () => {
  const at = (arrives?: number) => ({ arrives });
  expect(placingArrival(at(110), at(100), 120)).toBe(100);
  expect(placingArrival(at(130), at(100), 120)).toBeUndefined();
  expect(placingArrival(at(undefined), at(100), 120)).toBeUndefined();
  // Too late, or a missed connection, at the search and in time now.
  expect(placingArrival(at(110), at(130), 120)).toBe(110);
  expect(placingArrival(at(110), at(undefined), 120)).toBe(110);
  // No "Arrive by" time.
  expect(placingArrival(at(130), at(100))).toBe(100);
  expect(placingArrival(at(130), at(undefined))).toBe(130);
  expect([arrivesInTime(at(120), 120), arrivesInTime(at(121), 120)]).toEqual([120, undefined]);
});

it('keeps trains that still make the "Arrive by" time ahead of later ones that no longer do', () => {
  const trains = [35, 65, 70, undefined, 55].map(arrives => ({ times: { arrives } }));
  const shown = (limit: number, by?: number) => trainsShown(trains, limit, by).map(train => train.times.arrives);
  expect(shown(3, 60)).toEqual([undefined, 35, 55]);
  expect(shown(1, 60)).toEqual([55]);
  expect(shown(3, 30)).toEqual([70, undefined, 55]);
  expect(shown(3)).toEqual([35, 65, 70]);
});
