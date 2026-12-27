import type { LiveTrainsSnapshot } from '../data/liveTrains';
import { liveTrainKey, trainNumber as numberOf, type LiveTrain, type MarkedTrains } from './liveTrains';
import { MIN_CHANGE_MS, MIN_CHANGE_SECAUCUS_MS, type RailLeg, type RailSchedule, type RailTrip } from './railSchedule';

const MAX_DIFFERENCE_MS = 6 * 60 * 60_000;
const SECOND_MS = 1_000;

function liveCall(train: LiveTrain, stopIds: readonly string[], planned: number, feedAt: number): number | undefined {
  let best: number | undefined;
  let closest = Infinity;
  for (const [id, seconds, delay] of train.s) {
    if (id === null || seconds === null || !stopIds.includes(id)) continue;
    const at = feedAt + seconds * SECOND_MS;
    const difference = Math.abs(at - (delay ?? 0) * SECOND_MS - planned);
    if (difference >= closest) continue;
    closest = difference;
    best = at;
  }
  return best !== undefined && Math.abs(best - planned) <= MAX_DIFFERENCE_MS ? best : undefined;
}

/** Why a rider cannot take this train: NJ Transit cancelled it, or it is not stopping at the station where they get on or off. */
export type TrainOff = { kind: 'cancelled' } | { kind: 'skips'; station: number };

export function legOff({ trainNumber, date, from, to }: RailLeg, stations: RailSchedule['stations'], marked: MarkedTrains): TrainOff | undefined {
  const number = numberOf(trainNumber), train = number && marked.get(liveTrainKey(number, date));
  if (!train) return undefined;
  if (train.x) return { kind: 'cancelled' };
  const station = [from, to].find(index => {
    const calls = train.s.filter(([id]) => id !== null && stations[index]!.stopIds.includes(id));
    return calls.length > 0 && calls.every(([, , , skipped]) => skipped);
  });
  return station === undefined ? undefined : { kind: 'skips', station };
}

/** The first train of the trip that the rider cannot take. */
export function tripOff({ legs }: RailTrip, stations: RailSchedule['stations'], marked: MarkedTrains) {
  for (const [leg, train] of legs.entries()) {
    const off = legOff(train, stations, marked);
    if (off) return { ...off, leg };
  }
  return undefined;
}

export function liveTrainTimes(trip: RailTrip, stations: RailSchedule['stations'], snapshot?: LiveTrainsSnapshot) {
  const feedAt = snapshot?.state === 'live' ? snapshot.feedAt : null;
  const legs = trip.legs.map(leg => {
    const train = feedAt === null ? undefined : snapshot?.train(leg.trainNumber, leg.date);
    const at = (station: number, planned: number) => train && feedAt !== null ? liveCall(train, stations[station]!.stopIds, planned, feedAt) : undefined;
    const departure = at(leg.from, leg.departs), arrival = at(leg.to, leg.arrives);
    // Less than a minute off shows as on time, so every clock and total starts from the timetable minute.
    const departs = departure === undefined || trainDelay(departure, leg.departs)?.status === 'onTime' ? leg.departs : departure;
    return {
      departure,
      departs,
      live: departure !== undefined || arrival !== undefined,
      // With no usable arrival, a late train is as late at the end as it was leaving. A lead is not counted on.
      arrives: arrival !== undefined && arrival > departs ? arrival : leg.arrives + Math.max(0, departs - leg.departs),
    };
  });
  // Either train alone can shorten the wait; the timetable stands in for the one without a reading.
  const [first, second] = legs, next = trip.legs[1];
  const waitMs = next && second && (second.departure ?? next.departs) - first!.arrives;
  const change = waitMs === undefined ? undefined : { waitMs, tight: waitMs < MIN_CHANGE_SECAUCUS_MS, missed: waitMs < MIN_CHANGE_MS };
  const { departs } = first!;
  // Be at the station for whichever comes first, the timetable or an early train.
  const boards = Math.min(departs, trip.departs);
  return {
    legs,
    boards,
    departs,
    /** How much sooner than the timetable's the rider has to leave. */
    earlyMs: trip.departs - boards,
    /** Unknown after a missed connection. */
    arrives: change?.missed ? undefined : legs.at(-1)!.arrives,
    change,
    feedAt: legs.some(leg => leg.live) ? feedAt : null,
  };
}

export type LiveTrainTimes = ReturnType<typeof liveTrainTimes>;

type Arrival = Pick<LiveTrainTimes, 'arrives'>;

/** The arrival, or nothing when it is unknown or after the rider's "Arrive by" time (`by`, absent in the other modes). */
export const arrivesInTime = ({ arrives }: Arrival, by = Infinity) => arrives !== undefined && arrives <= by ? arrives : undefined;

/** The arrival that places a train in the list: the one from the minute search, so rows keep still between searches, unless the train has fallen behind or caught up since. */
export const placingArrival = (times: Arrival, rank: Arrival, by?: number) =>
  arrivesInTime(times, by) === undefined ? undefined : arrivesInTime(rank, by) ?? times.arrives;

/** Those that fit on screen, from trains in the list's order. With an "Arrive by" time, the latest that still make it, then late ones if there is room. */
export function trainsShown<T extends { times: Arrival }>(trains: readonly T[], limit: number, by?: number): T[] {
  if (by === undefined) return trains.slice(0, limit);
  const made = (train: T) => arrivesInTime(train.times, by) !== undefined;
  return [...trains.filter(train => !made(train)), ...trains.filter(made)].slice(-limit);
}

/** Against the timetable time on the card: NJ Transit's own delay counts from a schedule that is often a minute later at the first stop. */
export function trainDelay(live: number | undefined, planned: number) {
  if (live === undefined) return undefined;
  const minutes = (live - planned) / 60_000;
  if (minutes >= 1) return { status: 'late', minutes: Math.floor(minutes) } as const;
  return minutes <= -1 ? { status: 'early', minutes: Math.ceil(-minutes) } as const : { status: 'onTime', minutes: 0 } as const;
}
