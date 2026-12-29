import { FLEET_LIMIT_MS, FLEET_WAS_MAX, type FleetPlace } from '../src/domain/fleet';

type Held = { lat: number; lon: number; at: number; route?: string; was?: readonly FleetPlace[] };
const round5 = (value: number) => Math.round(value * 1e5) / 1e5;

/** The places a vehicle was at before its report of `at`, oldest first, none more than two minutes before it. A place it stood at
 *  is kept once, with the time it was first there, so its speed comes out as it really was. A place it had no route at starts no
 *  trail: such a vehicle is never shown (D115). */
export function placesBefore(held: Held | undefined, at: number): readonly FleetPlace[] | undefined {
  if (!held?.route) return;
  const was = held.was ?? [], last = was[was.length - 1], lat = round5(held.lat), lon = round5(held.lon);
  const again = last && last[0] === lat && last[1] === lon;
  const kept = (again ? was : [...was, [lat, lon, held.at] as const]).filter(place => place[2] < at && at - place[2] <= FLEET_LIMIT_MS);
  return kept.length ? kept.slice(-FLEET_WAS_MAX) : undefined;
}

/** What of them may be shown: nothing from before `oldest`. */
export function servedPlaces(was: readonly FleetPlace[] | undefined, oldest: number): { was?: readonly FleetPlace[] } {
  const places = was?.filter(place => place[2] >= oldest);
  return places?.length ? { was: places } : {};
}
