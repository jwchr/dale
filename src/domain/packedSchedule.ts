import type { Dataset, Trip } from './types';

/**
 * The same schedule in about a ninth of the bytes, for the first opening on a weak signal (Jeff, Dec 28, 2026:
 * "Yes, speed it up"). Many trips take the same minutes between the same stops, so each such run of gaps is
 * written once and a trip names its run and its start. Nothing is left out: `unpackSchedule` gives back every
 * trip exactly as it was.
 */
export interface PackedSchedule {
  v: 1;
  /** The version `/v1/schedule-version` answers for this schedule. */
  version: string;
  /** Everything but the trips, whose empty list holds their place, so the unpacked schedule reads byte for byte like the full one. */
  schedule: Dataset;
  services: string[];
  /** Seconds from each stop to the next. */
  runs: number[][];
  trips: { id: string[]; pattern: number[]; service: number[]; start: number[]; run: number[] };
  /** Trips with anything beyond the usual (arrivals equal to the departures, nothing else), by position. `arrivals: 0` means it has none. */
  more: [number, Record<string, unknown>][];
}

const same = (a: readonly (number | null)[], b: readonly number[]) => a.length === b.length && a.every((at, i) => at === b[i]);

export function packSchedule(ds: Dataset, version: string): PackedSchedule {
  const patterns = new Map(ds.patterns.map((pattern, i) => [pattern.id, i]));
  const services: string[] = [], serviceAt = new Map<string, number>(), runs: number[][] = [], runAt = new Map<string, number>();
  const place = <T>(list: T[], at: Map<string, number>, key: string, value: T) => {
    let i = at.get(key);
    if (i === undefined) { i = list.push(value) - 1; at.set(key, i); }
    return i;
  };
  const out: PackedSchedule['trips'] = { id: [], pattern: [], service: [], start: [], run: [] };
  const more: PackedSchedule['more'] = [];
  ds.trips.forEach(({ id, patternId, serviceId, times, arrivals, ...rest }, i) => {
    const gaps = times.slice(1).map((at, n) => at - times[n]!);
    out.id.push(id); out.pattern.push(patterns.get(patternId)!); out.service.push(place(services, serviceAt, serviceId, serviceId));
    out.start.push(times[0]!); out.run.push(place(runs, runAt, gaps.join(), gaps));
    const odd = { ...(arrivals === undefined ? { arrivals: 0 } : same(arrivals, times) ? {} : { arrivals }), ...rest };
    if (Object.keys(odd).length) more.push([i, odd]);
  });
  return { v: 1, version, schedule: { ...ds, trips: [] }, services, runs, trips: out, more };
}

/** Whether a saved schedule is this small kind, by the list only it has. */
export const isPacked = (value: unknown): boolean => !!value && typeof value === 'object' && 'runs' in value;

/** Throws on anything that is not a packed schedule. The result still goes through `parseDataset`, like any schedule. */
export function unpackSchedule(value: unknown): { raw: unknown; version: string } {
  const packed = value as PackedSchedule, columns = packed?.trips;
  if (packed?.v !== 1 || !/^[0-9a-f]{64}$/.test(packed.version) || !packed.schedule || !Array.isArray(packed.more) || !Array.isArray(columns?.id)
    || [columns.pattern, columns.service, columns.start, columns.run].some(column => column?.length !== columns.id.length)) throw new Error('Invalid packed schedule');
  const more = new Map(packed.more);
  const trips = columns.id.map((id, i): Trip => {
    let at = columns.start[i]!;
    const times = [at];
    for (const gap of packed.runs[columns.run[i]!]!) times.push(at += gap);
    const { arrivals, ...rest } = (more.get(i) ?? {}) as { arrivals?: 0 | Trip['arrivals'] };
    return { id, patternId: packed.schedule.patterns[columns.pattern[i]!]!.id, serviceId: packed.services[columns.service[i]!]!, times,
      ...(arrivals === 0 ? {} : { arrivals: arrivals ?? [...times] }), ...rest };
  });
  return { raw: { ...packed.schedule, trips }, version: packed.version };
}
