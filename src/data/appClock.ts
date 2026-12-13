import { zonedWallTime } from '../domain/time';

/** `?now=2026-11-04T07:50` pins the clock (New York wall time) for demos and tests. */
export function pinnedAppTime(search: string, tz: string): number | undefined {
  const value = new URLSearchParams(search).get('now') ?? '';
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value))) return Date.parse(value);
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  return m ? zonedWallTime(+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!, tz) : undefined;
}

export const appClockNow = (tz: string): number => pinnedAppTime(globalThis.location?.search ?? '', tz) ?? Date.now();
