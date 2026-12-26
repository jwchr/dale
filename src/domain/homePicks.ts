import { byId } from './datasetIndex';
import { distanceM, hasCoordinates, twinOf } from './direction';
import { samePlace } from './place';
import { rescueOptions, type RescueOption, type RescueWider } from './rescue';
import { withRescueSchedule } from './rescueSchedule';
import { DRIVING_MODEL, type Drive, type RoadPoint } from './roads';
import type { Dataset } from './types';
import type { WalkTable } from './walks';

const MAX_DISTANCE_M = 5_000;
/** Each drive costs the phone a few milliseconds. On the real schedule no stop past these ever got home sooner (568 searches, Dec 26, 2026). */
const MAX_DRIVES = 24;
const FASTEST_M_PER_MS = DRIVING_MODEL.maxMph * 0.44704 / 1_000;
const MIN_SAVING_MS = 5 * 60_000;

const byIdOrder = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const breakTie = (a: RescueOption, b: RescueOption) =>
  b.dep.departs - a.dep.departs || byIdOrder(a.dep.tripId, b.dep.tripId);
const byArrival = (a: RescueOption, b: RescueOption) => a.arrives - b.arrives || breakTie(a, b);

export const homePickSearchTime = (now: number) => Math.floor(now / 60_000) * 60_000;

export function homePickSearch(corridor: Dataset, from: string, homeId: string, now: number, usualRoute: string | undefined,
  wider: RescueWider, walks: WalkTable | undefined, enabled: boolean) {
  const { ds } = withRescueSchedule(corridor, enabled && wider.state === 'ready' ? wider.schedule : undefined);
  const home = byId(ds).stops.get(homeId);
  const nearby = new Map<string, { point: RoadPoint; distance: number }>();
  if (enabled && hasCoordinates(home)) {
    const twin = twinOf(ds, home);
    for (const stop of ds.stops) {
      if (!hasCoordinates(stop) || samePlace(ds, home.id, stop.id) || (twin && samePlace(ds, twin.id, stop.id))) continue;
      const distance = distanceM(stop, home);
      if (distance <= MAX_DISTANCE_M) nearby.set(stop.id, { point: { lat: stop.lat, lon: stop.lon }, distance });
    }
  }
  const bestAtStop = new Map<string, RescueOption>();
  const result = rescueOptions(corridor, from, homeId, now, usualRoute, undefined, undefined, wider, walks, nearby.size ? {
    stopIds: new Set(nearby.keys()),
    visit(option) {
      const previous = bestAtStop.get(option.alightStopId);
      if (!previous || byArrival(option, previous) < 0) bestAtStop.set(option.alightStopId, option);
    },
  } : undefined);
  const doorstep = enabled ? result.options.reduce<RescueOption | undefined>(
    (best, option) => !best || byArrival(option, best) < 0 ? option : best, undefined) : undefined;
  const candidates = [...bestAtStop.values()].map(option => {
    const { point, distance } = nearby.get(option.alightStopId)!;
    return { option, point, earliest: option.arrives + distance / FASTEST_M_PER_MS };
  }).sort((a, b) => a.earliest - b.earliest || breakTie(a.option, b.option) || byIdOrder(a.option.alightStopId, b.option.alightStopId))
    .slice(0, MAX_DRIVES);
  // A routed request only needs coordinates. Each origin is the bus stop because roads can be one-way.
  const searches = hasCoordinates(home) ? candidates.map(({ point }) => ({ from: point, stops: [{ lat: home.lat, lon: home.lon }] })) : [];
  return { result, doorstep, candidates, searches };
}

export type HomePickSearch = ReturnType<typeof homePickSearch>;
export type ClosePick = { option: RescueOption; minutes: number; homeAt: number };
type SearchAnswers = readonly (readonly (Drive | undefined)[])[];

const worthIt = ({ doorstep }: HomePickSearch, homeAt: number) => !doorstep || doorstep.arrives - homeAt >= MIN_SAVING_MS;

/** The bus plus a car ride that gets home first, unless the bus to the door is nearly as fast. No drives means the map failed. */
export function closePick(search: HomePickSearch, drives: SearchAnswers | undefined): ClosePick | undefined {
  let close: ClosePick | undefined;
  for (const [i, { option }] of search.candidates.entries()) {
    const drive = drives?.[i]?.[0];
    if (!drive) continue;
    const minutes = Math.ceil(drive.seconds / 60);
    const homeAt = option.arrives + minutes * 60_000;
    if (!close || homeAt < close.homeAt || (homeAt === close.homeAt && breakTie(option, close.option) < 0)) {
      close = { option, minutes, homeAt };
    }
  }
  return close && worthIt(search, close.homeAt) ? close : undefined;
}

/** Both picks are one bus: the rider can get off early for the car ride or stay on to the door. D88 shows that as one pick. */
export const sameBus = (close: ClosePick | undefined, doorstep: RescueOption | undefined) =>
  !!close && close.option.dep.tripInstanceId === doorstep?.dep.tripInstanceId;

/** The last close pick while new drives are worked out: only if the newest search still has that bus to that stop. */
export function keptClose(search: HomePickSearch, last: ClosePick | undefined): ClosePick | undefined {
  return last && worthIt(search, last.homeAt) && search.candidates.some(({ option }) => option.alightStopId === last.option.alightStopId
    && option.dep.tripInstanceId === last.option.dep.tripInstanceId) ? last : undefined;
}
