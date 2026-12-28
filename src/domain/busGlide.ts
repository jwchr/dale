/** The bus dot's glide between two NJ Transit GPS reports (D102, roadmap E2).
 *  The dot is always drawn on the straight line between the last two reports and ends exactly on the newest one:
 *  it never runs ahead of what was reported, so the map does not invent a position. */
export interface GlidePoint { lat: number; lon: number }

export const GLIDE_MS = 1000;
/** A bigger step is a gap in reports, not a drive we saw: the dot jumps. */
export const GLIDE_MAX_METERS = 1500;

/** Ground distance, good to well under 1% at these sizes. */
export function glideMeters(a: GlidePoint, b: GlidePoint): number {
  const dy = (b.lat - a.lat) * 111_320, dx = (b.lon - a.lon) * 111_320 * Math.cos(a.lat * Math.PI / 180);
  return Math.hypot(dx, dy);
}

/** Milliseconds the glide takes, or 0 for a jump (no move, a gap, a stale bus, or motion turned off). */
export function glideTime(from: GlidePoint | undefined, to: GlidePoint & { stale?: boolean }, motion: boolean): number {
  if (!from || !motion || to.stale) return 0;
  const meters = glideMeters(from, to);
  return Number.isFinite(meters) && meters >= 1 && meters <= GLIDE_MAX_METERS ? GLIDE_MS : 0;
}

/** Where the dot is after `elapsed` ms of a `total` ms glide; clamped, so it stops on the newest report. */
export function glideAt(from: GlidePoint, to: GlidePoint, elapsed: number, total: number): GlidePoint {
  const k = total > 0 && Number.isFinite(elapsed) ? Math.min(1, Math.max(0, elapsed / total)) : 1;
  return k >= 1 ? { lat: to.lat, lon: to.lon } : { lat: from.lat + (to.lat - from.lat) * k, lon: from.lon + (to.lon - from.lon) * k };
}

/** Where the last few quiet buses were standing, by the report they went quiet on. On this phone, in memory only. */
const rests = new Map<string, GlidePoint>();
const KEEP_RESTS = 20;
/** Where a bus that stopped reporting stands, in gray: where it was last drawn while driving, so it never jumps back to its
 *  report (Jeff, Dec 28, 2026: no stop-and-race). With nothing drawn, or a drawn place too far to be this drive, its report's own place. */
export function quietSpot(report: GlidePoint, drawn?: GlidePoint): GlidePoint {
  const key = `${report.lat},${report.lon}`;
  if (drawn && glideMeters(report, drawn) <= GLIDE_MAX_METERS) {
    rests.delete(key); rests.set(key, { lat: drawn.lat, lon: drawn.lon });
    if (rests.size > KEEP_RESTS) rests.delete(rests.keys().next().value!);
  }
  return rests.get(key) ?? { lat: report.lat, lon: report.lon };
}
