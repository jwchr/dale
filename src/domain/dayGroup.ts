import { njtNamedHolidaysIn } from './holidays';
import { localYmd, parseYmd, weekdayIndex } from './time';

export type DayKind = 'weekday' | 'saturday' | 'sunday';

export type DayGroup =
  | { kind: 'ordinary'; day: DayKind }
  | { kind: 'named'; name: string; season: number }
  | { kind: 'christmas-week'; day: DayKind; season: number };

/** A scheduled overnight arrival still belongs to its trip's original service date. */
export function serviceDateOf(scheduledEpochMs: number, tripServiceDate?: string): string {
  return tripServiceDate ?? localYmd(scheduledEpochMs, 'America/New_York');
}

export function dayGroup(serviceDate: string): DayGroup {
  const [year, month, date] = parseYmd(serviceDate);
  const earlyJanuary = month === 1 && date <= 2;
  const season = earlyJanuary ? year - 1 : year;
  const name = njtNamedHolidaysIn(year).get(serviceDate);
  if (name) return { kind: 'named', name, season };

  const weekday = weekdayIndex(serviceDate);
  const day = weekday === 5 ? 'saturday' : weekday === 6 ? 'sunday' : 'weekday';
  if (earlyJanuary || (month === 12 && date >= 24)) return { kind: 'christmas-week', day, season };
  return { kind: 'ordinary', day };
}

export function comparableKey(group: DayGroup): string {
  return group.kind === 'named' ? `named:${group.name}` : `${group.kind}:${group.day}`;
}

export function isPastSeasonMatch(today: DayGroup, other: DayGroup): boolean {
  if (comparableKey(today) !== comparableKey(other)) return false;
  if (today.kind === 'ordinary') return other.kind === 'ordinary';
  return other.kind !== 'ordinary' && other.season < today.season;
}
