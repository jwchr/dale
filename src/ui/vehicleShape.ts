import type { FleetVehicle2 } from '../domain/fleet';

export const RAIL_COLOR = '#f2a900';
/** One painted block of a vehicle. Lengths and widths are shares of the whole vehicle from its middle (the front is +0.5), heights shares of its roof. */
export interface VehiclePart { from: number; to: number; halfWide: number; base: number; height: number; color: string }
const HALF = 13, WIDE = 3, ROOF = 8, TOP = 7.4;

/** A vehicle in blocks. Light rail keeps one color and a train its line's; a bus wears the NJ Transit paint (D116): white body, black windows,
 *  blue, purple and orange stripes. */
export function vehicleParts(kind: FleetVehicle2['kind'], color: string): VehiclePart[] {
  const roof = kind === 'bus' ? ROOF : TOP;
  const part = (base: number, height: number, paint: string, from = -HALF, to = HALF, halfWide = WIDE): VehiclePart =>
    ({ from: from / (2 * HALF), to: to / (2 * HALF), halfWide: halfWide / (2 * WIDE), base: base / roof, height: height / roof, color: paint });
  if (kind === 'train') return [part(0.5, 3, color), part(3, TOP, '#c9ced6')];
  if (kind === 'lightrail') return [part(0.5, 3, RAIL_COLOR), part(3, 5.4, '#2b3340'), part(5.4, TOP, '#f4f6f8')];
  const parts = [
    part(0.3, 0.8, '#1b1f26'), part(0.8, 2.4, '#ffffff'),
    part(2.4, 2.8, '#f47b20'), part(2.8, 3.2, '#b5338a'), part(3.2, 3.6, '#0a3d91'),
    part(3.6, 5.6, '#12161c'), part(5.6, TOP, '#ffffff'),
    part(TOP, ROOF, '#59616d', -HALF * 0.45, HALF * 0.45, WIDE * 0.6),
    // The windshield wraps the front; white posts split the side glass into windows.
    part(2.4, 5.6, '#12161c', HALF - 0.6, HALF + 0.12, WIDE + 0.06),
    part(1, 2, '#fff3c4', HALF - 0.2, HALF + 0.16, WIDE * 0.85),
  ];
  for (let post = -HALF + 2.2; post < HALF - 3; post += 3.4) parts.push(part(3.6, 5.6, '#ffffff', post, post + 0.45, WIDE + 0.06));
  return parts;
}
