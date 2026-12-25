import { byId } from '../domain/datasetIndex';
import { GATE_MAX_AGE_MS, parseLaneGate, type GatePosting } from '../domain/gate';
import { validServiceDate } from '../domain/liveBus';
import { isServiceActive } from '../domain/schedule';
import type { Dataset } from '../domain/types';

/** `answered`: the routes NJ Transit answered for, and how old each answer is. Any other route's empty list proves nothing. */
export interface LiveGateReceipt { available: boolean; postings: GatePosting[]; answered: { route: string; ageMs: number }[]; arrivedAt: number }
/** Narrow, bounded public contract. Reject the entire snapshot if any posting is malformed. A posting for a bus that isn't
 * running that day is left out on its own: on a corrected holiday NJ Transit keeps naming the garage's weekday buses, and
 * on Christmas Day 2026 those hid every line's gates (see holidayCorrections.ts). */
export function parseLiveGates(value: unknown, ds: Dataset, requestMs: number, arrivedAt: number): LiveGateReceipt {
  if (!value || typeof value !== 'object' || !Number.isFinite(requestMs) || requestMs < 0 || !Number.isFinite(arrivedAt)) throw new Error('Invalid gate snapshot');
  const v = value as Record<string, unknown>;
  if (v.v === 1 && v.available === false) return { available: false, postings: [], answered: [], arrivedAt };
  if (v.v !== 1 || v.schemaVersion !== 1 || v.feedVersion !== ds.meta.feedVersion || !Array.isArray(v.postings) || v.postings.length > 2000) throw new Error('Invalid gate snapshot');
  const { trips, patterns, stops } = byId(ds);
  const seen = new Set<string>();
  const postings = v.postings.flatMap((raw: unknown): GatePosting[] => {
    if (!raw || typeof raw !== 'object') throw new Error('Invalid gate posting');
    const p = raw as Record<string, unknown>;
    const id = p.tripInstanceId;
    if (typeof id !== 'string') throw new Error('Invalid gate posting');
    const separator = id.lastIndexOf('@');
    const date = id.slice(separator + 1);
    const trip = separator > 0 ? trips.get(id.slice(0, separator)) : undefined;
    const pattern = trip && patterns.get(trip.patternId);
    const i = p.boardingIndex;
    const validGate = typeof p.gate === 'string' && /^\d{1,3}$/.test(p.gate);
    const validDoor = p.door === undefined || typeof p.door === 'string' && /^\d{1,2}$/.test(p.door);
    const parsed = validGate && validDoor && parseLaneGate(`${p.gate}${p.door ? '-' + p.door : ''}`);
    const key = JSON.stringify([p.tripInstanceId, i]);
    if (!pattern || !trip || !validServiceDate(date) || trip.estimated?.includes(i as number) || !Number.isSafeInteger(i) || (i as number) < 0 || (i as number) >= pattern.stopIds.length - 1 || pattern.noPickup?.includes(i as number) || stops.get(pattern.stopIds[i as number] ?? '')?.terminal !== 'PABT' || !parsed || p.source !== 'njt-departurevision' || typeof p.ageMs !== 'number' || !Number.isFinite(p.ageMs) || p.ageMs < 0 || seen.has(key)) throw new Error('Invalid gate posting');
    seen.add(key);
    if (!isServiceActive(ds.calendars[trip.serviceId], date)) return [];
    return [{ tripInstanceId: id, boardingIndex: i as number, ...parsed, source: 'njt-departurevision', observedAt: 0, ageMs: p.ageMs + requestMs }];
  });
  const answered = (Array.isArray(v.routes) ? v.routes : []).flatMap((raw: unknown) => {
    const r = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const ageMs = Number(v.generatedAt) - Number(r.lastSuccessAt ?? NaN) + requestMs;
    return typeof r.route === 'string' && (r.state === 'ready' || r.state === 'empty') && ageMs >= 0 ? [{ route: r.route, ageMs }] : [];
  });
  return { available: true, postings, answered, arrivedAt };
}
export function gateReceiptKnown(receipt: LiveGateReceipt | undefined, monoNow: number): boolean {
  if (!receipt?.available) return false;
  const age = monoNow - receipt.arrivedAt;
  return age >= 0 && age < GATE_MAX_AGE_MS;
}
export function currentGatePostings(receipt: LiveGateReceipt | undefined, monoNow: number): GatePosting[] {
  if (!receipt || !Number.isFinite(monoNow) || monoNow < receipt.arrivedAt) return [];
  return receipt.postings.map(p => ({ ...p, ageMs: p.ageMs + monoNow - receipt.arrivedAt, ageMeasuredAt: monoNow })).filter(p => p.ageMs < GATE_MAX_AGE_MS);
}
/** Routes whose own check is still current; its age keeps running after the receipt arrives (CodeRabbit, #557). */
export function currentAnsweredRoutes(receipt: LiveGateReceipt | undefined, monoNow: number): string[] {
  if (!receipt || !(monoNow >= receipt.arrivedAt)) return [];
  return receipt.answered.filter(r => r.ageMs + monoNow - receipt.arrivedAt < GATE_MAX_AGE_MS).map(r => r.route);
}
export async function loadLiveGates(api: string, ds: Dataset, signal: AbortSignal): Promise<LiveGateReceipt> {
  const start = performance.now();
  const response = await fetch(new URL('/v1/gates', api), { signal, cache: 'no-store', credentials: 'omit', redirect: 'error' });
  if (!response.ok) throw new Error('Gate service unavailable');
  const text = await response.text();
  if (text.length > 256 * 1024) throw new Error('Gate snapshot too large');
  const value: unknown = JSON.parse(text), arrivedAt = performance.now();
  const cacheAge = response.headers.get('age');
  const cacheMs = cacheAge === null ? 0 : /^\d+$/.test(cacheAge) ? Number(cacheAge) * 1000 : Infinity;
  return parseLiveGates(value, ds, arrivedAt - start + cacheMs, arrivedAt);
}
