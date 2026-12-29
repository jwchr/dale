import { FLEET_LIMIT_MS, FLEET_WAS_MAX, type FleetPlace } from '../src/domain/fleet';

type Held = { lat: number; lon: number; at: number; was?: readonly FleetPlace[] };
const round5 = (value: number) => Math.round(value * 1e5) / 1e5;

/** The places a vehicle was at before its report of `at`, oldest first, none more than two minutes before it. A place it stood at
 *  is kept once, with the time it was first there, so its speed comes out as it really was. */
export function placesBefore(held: Held | undefined, at: number): readonly FleetPlace[] | undefined {
  if (!held) return;
  const was = held.was ?? [], last = was[was.length - 1];
  const again = held.at >= at || (last && last[0] === held.lat && last[1] === held.lon);
  const kept = (again ? was : [...was, [held.lat, held.lon, held.at] as const]).filter(place => at - place[2] <= FLEET_LIMIT_MS);
  return kept.length ? kept.slice(-FLEET_WAS_MAX) : undefined;
}

/** What of them may be shown: nothing from before `oldest`. */
export function servedPlaces(was: readonly FleetPlace[] | undefined, oldest: number): { was?: readonly FleetPlace[] } {
  const places = was?.filter(place => place[2] >= oldest).map(([lat, lon, at]) => [round5(lat), round5(lon), at] as const);
  return places?.length ? { was: places } : {};
}
