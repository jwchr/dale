// When a bus reached Port Authority (D148, docs/plans/2027-01-01-port-authority-arrivals.md). Buses lose GPS under the terminal's
// roof, so almost none is ever seen at its last stop; nearly all of their last reports come from the ramp's way into the building.
// Pure. Between calls it carries times and one flag per bus, never coordinates.
import { metres } from './tripProgress.ts';
import type { GpsFix } from './gpsArrivals.ts';

/** The way back: off, nothing new is worked out, and the times already saved this way are left out and ranked last. */
export const TERMINAL_ARRIVALS = true;

/** Metres east and north of the "Port Authority drop off" stop, from the last reports of 1,366 buses on Dec 17, 30 and 31, 2026. */
const CENTER = { lat: 40.75671, lon: -73.99213 };
const BUILDING = { west: -170, east: 230, south: -140, north: 140 }, RAMPS = { west: -700, east: -170, south: -180, north: 260 };
/** A bus is on its way in while it is farther out than this and nearer the terminal than its first stop. */
export const FAR_M = 1000;
/** It was on its way in at most this long before it arrived. */
export const WAY_IN_MS = 30 * 60_000;
/**
 * A report on the ramps with none after it for this long: the bus went in. One that reports again sooner was still on its way
 * (at 3 minutes 1 in 27 did). One first seen at the terminal after a longer silence is no longer arriving: it may be leaving.
 */
export const SILENT_MS = 8 * 60_000;
/** Two reports further apart than this say nothing about the time between them. */
export const BRACKET_MS = 3 * 60_000;
/** Half a usual wait between two reports of one bus: how long after its last report on the ramps it reached the entrance. */
export const RAMP_TO_ENTRANCE_MS = 17_000;
/** With no report from any bus for longer than this, silence says nothing about one of them. */
export const FEED_GAP_MS = 90_000;

export type TerminalSpot = 'building' | 'ramps' | 'elsewhere';
export function terminalSpot(p: { lat: number; lon: number }): TerminalSpot {
  const east = (p.lon - CENTER.lon) * 84_300, north = (p.lat - CENTER.lat) * 111_320;
  const inside = (box: typeof BUILDING) => east >= box.west && east <= box.east && north >= box.south && north <= box.north;
  return inside(BUILDING) ? 'building' : inside(RAMPS) ? 'ramps' : 'elsewhere';
}

/** [its newest report, when it was last on its way in, 1 when that report was on the ramps, the newest report of any bus since]. */
export type TerminalCarry = [at: number, wayInAt: number, onRamps: 0 | 1, heardAt: number];
/** Estimated, like every other GPS arrival. The bounds are the reports it lies between, where there are two. */
export interface TerminalPass { at: number; notBefore?: number; notAfter?: number }
type Place = { lat: number; lon: number };

/**
 * One bus on one trip that ends at the terminal. `heard` is when any bus reported, in time order: it tells a bus that went
 * inside from a feed that stopped. A counted bus starts over, so it counts again only after another way in.
 */
export function terminalArrival(ends: { first: Place; last: Place }, fixes: readonly GpsFix[], heard: readonly number[], carry?: TerminalCarry): { pass?: TerminalPass; carry?: TerminalCarry } {
  let state = carry, pass: TerminalPass | undefined;
  /** Wait on through the other buses' reports before `until`. */
  const wait = (until: number) => {
    if (!state?.[2]) return;
    let [at, wayInAt, , heardAt] = state;
    for (const t of heard) {
      if (t <= heardAt) continue;
      if (t >= until) break;
      // The feed stopped for a while: this silence proves nothing. The bus can still be seen going in.
      if (t - heardAt > FEED_GAP_MS) { state = [at, wayInAt, 0, t]; return; }
      heardAt = t;
      if (t - at < SILENT_MS) continue;
      pass ??= { at: at + RAMP_TO_ENTRANCE_MS, notBefore: at };
      state = undefined; return;
    }
    state = [at, wayInAt, 1, heardAt];
  };
  for (const fix of [...fixes].sort((a, b) => a.at - b.at)) {
    if (state && fix.at <= state[0]) continue;
    wait(fix.at);
    const spot = terminalSpot(fix), out = metres(ends.last, fix);
    const wayInAt = out > FAR_M && out < metres(ends.first, fix) ? fix.at : state && fix.at - state[0] <= SILENT_MS ? state[1] : undefined;
    // Not on its way in, or too long ago: a bus waiting at the terminal for its next trip never counts.
    if (wayInAt === undefined || fix.at - wayInAt > WAY_IN_MS) { state = undefined; continue; }
    // A late report never takes back how far the feed was heard: that would look like a gap.
    if (spot !== 'building') { state = [fix.at, wayInAt, spot === 'ramps' ? 1 : 0, Math.max(fix.at, state?.[3] ?? 0)]; continue; }
    const before = state && fix.at - state[0] <= BRACKET_MS ? state[0] : undefined;
    // From the ramps it went in between the two reports. From farther away, only its first report inside says anything.
    const fromRamps = before !== undefined && state![2] === 1;
    pass ??= { at: fromRamps ? Math.round((before + fix.at) / 2) : fix.at, ...(before !== undefined ? { notBefore: before } : {}), notAfter: fix.at };
    state = undefined;
  }
  wait(Infinity);
  return { ...(pass ? { pass } : {}), ...(state ? { carry: state } : {}) };
}
