// The proof before the answers move to the history kept by day (docs/plans/2026-12-25-arrival-history-by-day.md, step 3).
// Counts only. Both checks read the new rows with `readSlot`, never with the code that wrote them.
import { cellId, datesOf, type ConfidenceCell, type ConfidenceKey, type ServiceDayType } from './arrivalConfidence';
import { asStored, cellFromDays, compareArrivals, readSlot, type DayArrival, type DaysRow, type DayTypeLookup, type SlotMonth } from './arrivalDays';

/** `same`: the kept entry itself. `kept`: the rule keeps another arrival of that slot and date. `missing` and `different` must stay 0. */
export interface ReplayCheck { same: number; kept: number; missing: number; different: number }
export const noReplayCheck = (): ReplayCheck => ({ same: 0, kept: 0, missing: 0, different: 0 });
/** One replayed arrival against its own slot and date. */
export function checkArrival(row: DaysRow | undefined, month: string, slot: string, arrival: DayArrival): keyof ReplayCheck {
  const body = row && Object.hasOwn(row.slots, slot) ? row.slots[slot] : undefined;
  if (!row || body === undefined) return 'missing';
  const found = readSlot(month, row.svc, body);
  if (!found) return 'different';
  const kept = found.arrivals.find(a => a.day === arrival.day);
  if (!kept) return 'missing';
  const order = compareArrivals(kept, asStored(arrival));
  return order === 0 ? 'same' : order < 0 ? 'kept' : 'different';
}

/** Old counts against the days, slot by slot. A slot whose dates differ is counted by date, so each date can be explained. */
export interface OldNew {
  slots: number; same: number;
  /** Same dates, but another histogram, record or sample gap. */
  changed: number;
  datesDiffer: number; onlyOld: number; onlyNew: number;
  /** A date with no known day type, or a slot that cannot be read. */
  unavailable: number;
  /** Arrivals of a date the old counts have and the days do not, and the other way round. */
  onlyOldDates: Record<string, number>; onlyNewDates: Record<string, number>;
}
export const noOldNew = (): OldNew => ({ slots: 0, same: 0, changed: 0, datesDiffer: 0, onlyOld: 0, onlyNew: 0, unavailable: 0, onlyOldDates: {}, onlyNewDates: {} });
const add = (to: Record<string, number>, dates: readonly string[]) => { for (const d of dates) to[d] = (to[d] ?? 0) + 1; };
/** Record times are rebuilt from whole seconds, so they may differ by up to one. */
const sameRecord = (a: ConfidenceCell['w'], b: ConfidenceCell['w']) => a[0] === b[0] && a[1] === b[1] && Math.abs(a[2] - b[2]) <= 1000;
function sameCell(a: ConfidenceCell, b: ConfidenceCell): boolean {
  return a.c.length === b.c.length && a.c.every((n, i) => n === b.c[i]) && a.f === b.f && a.l === b.l
    && a.u[0] === b.u[0] && a.u[1] === b.u[1] && sameRecord(a.w, b.w) && sameRecord(a.b, b.b) && sameRecord(a.e, b.e);
}
export interface HourRows {
  route: string; direction: 0 | 1;
  /** The old cells of each day type, and the new row of each month. */
  old: Partial<Record<ServiceDayType, Record<string, ConfidenceCell>>>;
  months: { month: string; row: DaysRow }[];
}
/** One route, direction and hour of both histories. Adds to `out`, and to `arrivals` how many the days hold for each date. */
export function compareHour(hour: HourRows, typeOf: DayTypeLookup, timeZone: string, out: OldNew, arrivals: Record<string, number>): void {
  const slots = new Map<string, SlotMonth[] | null>();
  for (const { month, row } of hour.months) for (const [slot, body] of Object.entries(row.slots)) {
    const read = readSlot(month, row.svc, body), known = slots.get(slot);
    if (!read) { slots.set(slot, null); continue; }
    for (const a of read.arrivals) { const date = month + String(a.day).padStart(2, '0'); arrivals[date] = (arrivals[date] ?? 0) + 1; }
    if (known === null || !read.arrivals.length) continue;
    if (known) known.push(read); else slots.set(slot, [read]);
  }
  // Such a slot has no day type to count under, so it counts once.
  const unavailable = new Set<string>();
  for (const dayType of ['weekday', 'saturday', 'sunday'] as const) {
    const cells = hour.old[dayType] ?? {};
    for (const slot of new Set([...Object.keys(cells), ...slots.keys()])) {
      const at = slot.indexOf('|'), key: ConfidenceKey = { route: hour.route, direction: hour.direction, stopId: slot.slice(at + 1), schedMinute: +slot.slice(0, at), dayType };
      const old = Object.hasOwn(cells, slot) ? cells[slot] : undefined, months = slots.get(slot);
      const now = months === null || cellId(key) !== slot ? 'unavailable' : months && cellFromDays(months, key, typeOf, timeZone);
      if (!old && !now) continue;
      if (now === 'unavailable') { unavailable.add(slot); continue; }
      out.slots++;
      if (old && now && old.d === now.d) { if (sameCell(old, now)) out.same++; else out.changed++; continue; }
      if (old && now) out.datesDiffer++; else if (old) out.onlyOld++; else out.onlyNew++;
      const was = new Set(old ? datesOf(old.d) : []), is = new Set(now ? datesOf(now.d) : []);
      add(out.onlyOldDates, [...was].filter(d => !is.has(d))); add(out.onlyNewDates, [...is].filter(d => !was.has(d)));
    }
  }
  out.slots += unavailable.size; out.unavailable += unavailable.size;
}
