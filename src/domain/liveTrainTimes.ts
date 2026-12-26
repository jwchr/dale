import type { LiveTrainsSnapshot } from '../data/liveTrains';
import type { LiveTrain } from './liveTrains';
import { MIN_CHANGE_MS, MIN_CHANGE_SECAUCUS_MS, type RailSchedule, type RailTrip } from './railSchedule';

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

export function liveTrainTimes(trip: RailTrip, stations: RailSchedule['stations'], snapshot?: LiveTrainsSnapshot) {
  const feedAt = snapshot?.state === 'live' ? snapshot.feedAt : null;
  const legs = trip.legs.map(leg => {
    const train = feedAt === null ? undefined : snapshot?.train(leg.trainNumber, leg.date);
    return {
      departure: train && feedAt !== null ? liveCall(train, stations[leg.from]!.stopIds, leg.departs, feedAt) : undefined,
      arrival: train && feedAt !== null ? liveCall(train, stations[leg.to]!.stopIds, leg.arrives, feedAt) : undefined,
    };
  });
  // Either train alone can shorten the wait; the timetable stands in for the one without a reading.
  const next = trip.legs[1];
  const waitMs = next && (legs[1]?.departure ?? next.departs) - (legs[0]?.arrival ?? trip.legs[0].arrives);
  const change = waitMs === undefined ? undefined : { waitMs, tight: waitMs < MIN_CHANGE_SECAUCUS_MS, missed: waitMs < MIN_CHANGE_MS };
  const live = legs[0]?.departure, status = trainDelay(live, trip.departs)?.status;
  // Less than a minute off shows as on time, so every clock and total starts from the timetable minute.
  const departs = live !== undefined && status !== 'onTime' ? live : trip.departs;
  // Be at the station for whichever comes first, the timetable or an early train.
  const boards = Math.min(departs, trip.departs);
  const arrives = legs.at(-1)?.arrival ?? trip.arrives;
  return {
    legs,
    boards,
    departs,
    /** How much sooner than the timetable's the rider has to leave. */
    earlyMs: trip.departs - boards,
    /** Unknown after a missed connection, or when a late train has already passed the timetable's arrival. */
    arrives: change?.missed || arrives <= departs ? undefined : arrives,
    change,
    feedAt: legs.some(leg => leg.departure !== undefined || leg.arrival !== undefined) ? feedAt : null,
  };
}

export type LiveTrainTimes = ReturnType<typeof liveTrainTimes>;

/** Against the timetable time on the card: NJ Transit's own delay counts from a schedule that is often a minute later at the first stop. */
export function trainDelay(live: number | undefined, planned: number) {
  if (live === undefined) return undefined;
  const minutes = (live - planned) / 60_000;
  if (minutes >= 1) return { status: 'late', minutes: Math.floor(minutes) } as const;
  return minutes <= -1 ? { status: 'early', minutes: Math.ceil(-minutes) } as const : { status: 'onTime', minutes: 0 } as const;
}
