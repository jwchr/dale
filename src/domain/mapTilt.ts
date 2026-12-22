// The tilted "3D" street map (D110): which way the camera looks, and where it starts.
// Pure: stop and bus coordinates in, a camera out. Nothing here knows about the map library.

/** How far the camera leans over, in degrees from straight down. */
export const TILT_PITCH = 62;
/** The steepest lean a rider can reach by hand. */
export const TILT_MAX_PITCH = 75;
/** Close enough that buildings stand up, far enough to see the skyline and the route ahead. */
export const TILT_ZOOM = 13.5;

interface Point { lat: number; lon: number }
interface TiltStop extends Point { state: 'passed' | 'next' | 'alight' | 'ahead' }

/** Compass direction from one point to another, in degrees clockwise from north (0 to 360). */
export function bearingBetween(from: Point, to: Point): number {
  const rad = Math.PI / 180, lat1 = from.lat * rad, lat2 = to.lat * rad, dLon = (to.lon - from.lon) * rad;
  const y = Math.sin(dLon) * Math.cos(lat2), x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  const deg = Math.atan2(y, x) / rad;
  return Number.isFinite(deg) ? (deg + 360) % 360 : 0;
}

/** The camera looks the way the rider travels: from the boarding stop toward the stop where they get off, or
 *  from the first listed stop to the last. One fixed direction for the whole ride, so the map never spins. */
export function tripBearing(stops: TiltStop[]): number {
  if (stops.length < 2) return 0;
  const board = stops.find(s => s.state === 'next'), off = stops.find(s => s.state === 'alight');
  const from = board && off && board !== off ? board : stops[0], to = board && off && board !== off ? off : stops[stops.length - 1];
  if (!from || !to || (from.lat === to.lat && from.lon === to.lon)) return 0;
  return bearingBetween(from, to);
}

/** The camera aims a little past the bus or stop, so more of the way ahead is on screen than of the way behind. */
export const TILT_LEAD_METERS = 600;

/** The point a given distance from a start, in a compass direction (short distances; flat-earth is exact enough). */
export function aheadOf(from: Point, bearing: number, meters: number): Point {
  const rad = Math.PI / 180, perDegree = 111_320;
  return { lat: from.lat + meters * Math.cos(bearing * rad) / perDegree, lon: from.lon + meters * Math.sin(bearing * rad) / (perDegree * Math.cos(from.lat * rad)) };
}

/** Where the tilted map starts: just ahead of the bus when it is reporting, else of the rider's stop, else of the first stop. */
export function tiltStart(stops: TiltStop[], bus?: Point): { center: [number, number]; zoom: number; pitch: number; bearing: number } | undefined {
  const at = bus ?? stops.find(s => s.state === 'next') ?? stops.find(s => s.state !== 'passed') ?? stops[0];
  if (!at) return undefined;
  const bearing = tripBearing(stops), centre = stops.length > 1 ? aheadOf(at, bearing, TILT_LEAD_METERS) : at;
  return { center: [centre.lon, centre.lat], zoom: TILT_ZOOM, pitch: TILT_PITCH, bearing };
}

/** Whether a screen point sits on a map of this size, a margin in from each edge (so a dot is whole, not cut off). */
export function onMap(at: { x: number; y: number }, width: number, height: number, margin = 24): boolean {
  return at.x >= margin && at.x <= width - margin && at.y >= margin && at.y <= height - margin;
}
