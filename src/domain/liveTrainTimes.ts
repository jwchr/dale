import type { LiveTrainsSnapshot } from '../data/liveTrains';
import type { LiveTrain } from './liveTrains';
import { MIN_CHANGE_MS, MIN_CHANGE_SECAUCUS_MS, type RailSchedule, type RailTrip } from './railSchedule';

const MAX_DIFFERENCE_MS = 6 * 60 * 60_000;
const SECOND_MS = 1_000;

type LiveCall = { at: number; delay: number | null };

function liveCall(train: LiveTrain, stopIds: readonly string[], planned: number, feedAt: number): LiveCall | undefined {
  let best: LiveCall | undefined;
  let closest = Infinity;
  for (const [id, seconds, delay] of train.s) {
    if (id === null || seconds === null || !stopIds.includes(id)) continue;
    const at = feedAt + seconds * SECOND_MS;
    const difference = Math.abs(at - (delay ?? 0) * SECOND_MS - planned);
    if (difference >= closest) continue;
    closest = difference;
    best = { at, delay };
  }
  return best && Math.abs(best.at - planned) <= MAX_DIFFERENCE_MS ? best : undefined;
}

export function liveTrainTimes(trip: RailTrip, stations: RailSchedule['stations'], snapshot?: LiveTrainsSnapshot) {
  const feedAt = snapshot?.state === 'live' ? snapshot.feedAt : null;
  const legs = trip.legs.map(leg => {
    const train = feedAt === null ? undefined : snapshot?.train(leg.trainNumber, leg.date);
    return {
      departure: train && feedAt !== null ? liveCall(train, stations[leg.from]!.stopIds, leg.departs, feedAt) : undefined,
      arrival: train && feedAt !== null ? liveCall(train, stations[leg.to]!.stopIds, leg.arrives, feedAt) : undefined,
    };
  });
  const firstArrival = legs[0]?.arrival?.at;
  const nextDeparture = legs[1]?.departure?.at ?? trip.legs[1]?.departs;
  const waitMs = firstArrival !== undefined && nextDeparture !== undefined ? nextDeparture - firstArrival : trip.change?.waitMs;
  return {
    legs,
    departs: legs[0]?.departure?.at ?? trip.departs,
    arrives: legs.at(-1)?.arrival?.at ?? trip.arrives,
    change: waitMs === undefined ? undefined : { waitMs, tight: waitMs < MIN_CHANGE_SECAUCUS_MS, missed: waitMs < MIN_CHANGE_MS },
    feedAt: legs.some(leg => leg.departure || leg.arrival) ? feedAt : null,
  };
}

export type LiveTrainTimes = ReturnType<typeof liveTrainTimes>;

export function trainDelay(delay: number | null | undefined) {
  if (delay == null) return undefined;
  const minutes = Math.floor(Math.abs(delay) / 60);
  return { status: minutes === 0 ? 'onTime' : delay < 0 ? 'early' : 'late', minutes } as const;
}
