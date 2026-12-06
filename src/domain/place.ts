// A station can have several scheduled stop IDs. Match platforms within the same station while
// keeping the trip's exact stop ID, so a match never names or guesses a gate.
import type { Dataset, Pattern } from './types';

export function isNyTerminal(terminal?: string): terminal is 'PABT' | 'GWB' {
  return terminal === 'PABT' || terminal === 'GWB';
}

const terminals = new WeakMap<Dataset, Map<string, 'PABT' | 'GWB'>>();
function terminalIds(ds: Dataset) {
  let ids = terminals.get(ds);
  if (!ids) {
    ids = new Map();
    for (const stop of ds.stops) if (isNyTerminal(stop.terminal)) ids.set(stop.id, stop.terminal);
    terminals.set(ds, ids);
  }
  return ids;
}

/** The same stop, or two platforms at the same New York station. */
export function samePlace(ds: Dataset, a: string, b: string): boolean {
  if (a === b) return true;
  const ids = terminalIds(ds), terminal = ids.get(a);
  return terminal !== undefined && terminal === ids.get(b);
}

/** The New York station a stop belongs to (any platform), or undefined for every other stop. */
export function nyTerminalAt(ds: Dataset, id: string | undefined): 'PABT' | 'GWB' | undefined {
  return id === undefined ? undefined : terminalIds(ds).get(id);
}

/** First index at or after `from` where the pattern serves the rider's stop; -1 when it does not. */
export function placeIndex(ds: Dataset, pattern: Pattern, stopId: string, from = 0): number {
  for (let i = Math.max(0, from); i < pattern.stopIds.length; i++) if (samePlace(ds, pattern.stopIds[i]!, stopId)) return i;
  return -1;
}

/**
 * Where a rider can board at `stopId` on this pattern: the first matching stop that the bus
 * leaves for somewhere else. NY-bound trips pass "Port Authority drop off" just before their
 * last Port Authority stop, and that is an arrival, not a departure to New Jersey.
 */
export function boardIndex(ds: Dataset, pattern: Pattern, stopId: string): number {
  // Prefer the rider's exact stop ID over equivalent platforms.
  const exact = pattern.stopIds.indexOf(stopId);
  const i = exact >= 0 ? exact : placeIndex(ds, pattern, stopId);
  if (i < 0) return -1;
  for (let k = i + 1; k < pattern.stopIds.length; k++) if (!samePlace(ds, pattern.stopIds[k]!, stopId)) return i;
  return -1;
}

/**
 * Where a rider heading to `stopId` gets off, searching after `from` (CodeRabbit, #241): the rider's exact stop
 * when the trip calls there; otherwise the last equivalent terminal call that allows getting off.
 */
export function dropIndex(ds: Dataset, pattern: Pattern, stopId: string, from: number): number {
  const exact = pattern.stopIds.indexOf(stopId, Math.max(0, from));
  if (exact >= 0) return exact;
  for (let i = pattern.stopIds.length - 1; i >= Math.max(0, from); i--)
    if (samePlace(ds, pattern.stopIds[i]!, stopId) && !pattern.noDropOff?.includes(i)) return i;
  return -1;
}

/** dropIndex, but only a call where riders may get off; -1 otherwise (Greptile review of #348). */
export function alightableIndex(ds: Dataset, pattern: Pattern, stopId: string, from: number): number {
  const i = dropIndex(ds, pattern, stopId, from);
  return i >= 0 && !pattern.noDropOff?.includes(i) ? i : -1;
}

/**
 * A rider can board at this call when pickup is allowed and the bus goes on to another place.
 * Calls followed only by other platforms at the same terminal are part of the inbound end.
 */
export function canBoardAt(ds: Dataset, pattern: Pattern, index: number): boolean {
  const id = pattern.stopIds[index];
  return id !== undefined && !pattern.noPickup?.includes(index)
    && pattern.stopIds.slice(index + 1).some(later => !samePlace(ds, later, id));
}
