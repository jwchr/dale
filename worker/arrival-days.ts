// The arrival history kept by day (docs/plans/2026-12-25-arrival-history-by-day.md), beside the older per-day-type counts.
// Every measured arrival stays separate, next to the dates its stop time was scheduled. The owner of these tables is
// ArrivalConfidence: it reserves the writes, opens the transaction and keeps the counters. No vehicle or trip ID,
// coordinate or raw sample is stored here. Rows are read, changed and written one at a time to keep memory small.
import { addArrival, addScheduled, daysRowId, dayArrivalOf, emptyDaysRow, lineSchedule, linesOn, type DayArrival, type DaysRow } from '../src/domain/arrivalDays';
import { MAX_LATE_SECONDS, type ArrivalEvent, type ServiceDayType } from '../src/domain/arrivalConfidence';
import type { Dataset } from '../src/domain/types';
import type { HistoryStorage } from './history-journal';

/** A row of either table stops growing here. */
export const MAX_ROW_BYTES = 1_000_000;
/** One step of noting a date's schedule covers whole lines until it has at least this many stop times. */
export const NOTE_STOP_TIMES = 8_000;
export interface DaysCounters {
  rows: number; slots: number; arrivals: number; bytes: number;
  /** Arrivals a full row could not take. They stay in the archive for a replay. */
  refusedRowLimit: number;
  /** Times a row could not be read and was left as it was. */
  unreadableRows: number;
  /** Times noting a date's schedule failed. It is tried again an hour later. */
  noteFailures: number;
}
export const noDays = (): DaysCounters => ({ rows: 0, slots: 0, arrivals: 0, bytes: 0, refusedRowLimit: 0, unreadableRows: 0, noteFailures: 0 });
type RowId = ReturnType<typeof daysRowId>;
type Types = Record<string, ServiceDayType>;
/** One service date: the day type of each service, how far its scheduled stop times are noted, and how many rows could not take theirs. */
interface DateRow { v: 1; types: Types; context?: string; after?: string; lastAt?: number; gaps?: number }
export interface DaysBatch {
  rows: Map<string, { id: RowId; arrivals: { slot: string; service: string; arrival: DayArrival }[] }>;
  types: Map<string, Types>;
}
/** Some lines of one date, ready to write. */
export interface DateStep { date: string; context: string; rows: { id: RowId; slots: [string, string][] }[]; types: Types; lastAt: number; after: string; done: boolean; incomplete: boolean }
const bytesOf = (text: string) => new TextEncoder().encode(text).byteLength;

export class ArrivalDays {
  constructor(private readonly storage: HistoryStorage) {
    storage.sql.exec('CREATE TABLE IF NOT EXISTS dale_arrival_days (route TEXT NOT NULL, direction INTEGER NOT NULL, hour INTEGER NOT NULL, month TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(route,direction,hour,month)) WITHOUT ROWID');
    storage.sql.exec('CREATE TABLE IF NOT EXISTS dale_arrival_dates (date TEXT PRIMARY KEY, done INTEGER NOT NULL, body TEXT NOT NULL) WITHOUT ROWID');
  }
  /** Sort a batch of measured arrivals by the row they belong to. */
  batch(events: readonly ArrivalEvent[]): DaysBatch {
    const out: DaysBatch = { rows: new Map(), types: new Map() };
    for (const e of events) {
      const found = dayArrivalOf(e);
      if (!found) continue;
      const id = daysRowId(e.key, e.serviceDate), key = JSON.stringify(id);
      const row = out.rows.get(key);
      if (row) row.arrivals.push(found); else out.rows.set(key, { id, arrivals: [found] });
      const types = out.types.get(e.serviceDate) ?? {};
      types[found.service] ??= e.key.dayType;
      out.types.set(e.serviceDate, types);
    }
    return out;
  }
  /** The most rows `write` can change, for the caller's reservation. */
  units(batch: DaysBatch) { return batch.rows.size + batch.types.size; }
  /** Inside the caller's transaction. Returns how many arrivals are new here. */
  write(batch: DaysBatch, counters: DaysCounters): number {
    let added = 0;
    for (const { id, arrivals } of batch.rows.values()) added += this.change(id, counters, row => {
      let changed = false, fresh = 0;
      for (const a of arrivals) {
        const before = row.slots[a.slot]?.[0].length ?? 0;
        if (!addArrival(row, a.slot, a.service, a.arrival)) continue;
        changed = true;
        if (row.slots[a.slot]![0].length > before) fresh++;
      }
      return { changed, fresh };
    }) ?? 0;
    for (const [date, types] of batch.types) {
      const found = this.date(date), known = found?.row.types ?? {};
      // The schedule noted for the date decides a service's day type; an arrival only fills one that is not there yet.
      if (Object.keys(types).every(service => Object.hasOwn(known, service))) continue;
      this.saveDate(date, found?.done ?? false, { ...(found?.row ?? { v: 1 }), types: { ...types, ...known } }, counters);
    }
    return added;
  }
  /** How many of these arrivals the table does not have yet, without any write. */
  countNew(batch: DaysBatch): number {
    let fresh = 0;
    for (const { id, arrivals } of batch.rows.values()) {
      const text = this.body(id);
      let row: DaysRow;
      try { row = text === undefined ? emptyDaysRow() : this.parse(text); } catch { continue; }
      for (const a of arrivals) {
        const before = row.slots[a.slot]?.[0].length ?? 0;
        addArrival(row, a.slot, a.service, a.arrival);
        if (row.slots[a.slot]![0].length > before) fresh++;
      }
    }
    return fresh;
  }
  /**
   * The next lines of a date whose scheduled stop times are still to be noted. 'done' when all are, 'not-covered' when
   * this schedule has no trip on that date. A different schedule starts an unfinished date over, which adds nothing twice,
   * and with `recheck` a finished one too. The earlier schedule's stop times stay: the date was scheduled under both.
   */
  nextStep(ds: Dataset, context: string, date: string, recheck = false, incomplete = false): DateStep | 'done' | 'not-covered' {
    const found = this.date(date);
    if (found?.done && !(recheck && found.row.context !== context)) {
      // Nothing is left to note, but a date marked complete before another of its schedules proved unreadable is not.
      if (!incomplete || found.row.gaps) return 'done';
      return { date, context: found.row.context ?? context, rows: [], types: {}, lastAt: 0, after: found.row.after ?? '', done: true, incomplete };
    }
    const lines = linesOn(ds, date);
    if (!lines.length) return 'not-covered';
    const after = found?.row.context === context ? found.row.after : undefined;
    const left = after === undefined ? lines : lines.filter(l => l.line > after);
    const step: DateStep = { date, context, rows: [], types: {}, lastAt: 0, after: after ?? '', done: false, incomplete };
    let stopTimes = 0, taken = 0;
    for (const line of left) {
      if (stopTimes >= NOTE_STOP_TIMES) break;
      const schedule = lineSchedule(ds, date, line);
      for (const r of schedule.rows) step.rows.push({ id: { route: line.line, direction: r.direction, hour: r.hour, month: date.slice(0, 6) }, slots: r.slots });
      Object.assign(step.types, schedule.types);
      step.lastAt = Math.max(step.lastAt, schedule.lastAt); step.after = line.line;
      stopTimes += schedule.stopTimes; taken++;
    }
    step.done = taken === left.length;
    return step;
  }
  /**
   * Inside the caller's transaction: at most `step.rows.length + 1` rows. A full or unreadable row cannot take its stop
   * times, now or on a retry, so the date still finishes, but as incomplete: it never counts as a fully known schedule.
   */
  writeStep(step: DateStep, counters: DaysCounters): void {
    const day = +step.date.slice(6), before = this.date(step.date)?.row;
    let gaps = Math.max(before?.gaps ?? 0, step.incomplete ? 1 : 0);
    for (const { id, slots } of step.rows) if (this.change(id, counters, row => {
      let changed = false;
      for (const [slot, service] of slots) changed = addScheduled(row, slot, service, day) || changed;
      return { changed, fresh: 0 };
    }) === undefined) gaps++;
    this.saveDate(step.date, step.done, { v: 1, types: { ...before?.types, ...step.types }, context: step.context, after: step.after, ...(gaps ? { gaps } : {}),
      lastAt: Math.max(before?.lastAt ?? 0, step.lastAt + MAX_LATE_SECONDS * 1000) }, counters);
  }
  /** Health: how many service dates have all their scheduled stop times, the first and newest of them, and how many finished with some missing. */
  dates() {
    const row = this.storage.sql.exec('SELECT COUNT(*) AS n, MIN(date) AS first, MAX(date) AS last FROM dale_arrival_dates WHERE done=1').toArray()[0];
    const incomplete = this.storage.sql.exec('SELECT COUNT(*) AS n FROM dale_arrival_dates WHERE done=2').toArray()[0];
    return { incompleteDates: Number(incomplete?.n ?? 0), scheduledDates: Number(row?.n ?? 0), firstScheduledDate: row?.first ?? null, lastScheduledDate: row?.last ?? null };
  }

  private body(id: RowId): string | undefined {
    const found = this.storage.sql.exec('SELECT body FROM dale_arrival_days WHERE route=? AND direction=? AND hour=? AND month=?', id.route, id.direction, id.hour, id.month).toArray()[0];
    return found && String(found.body);
  }
  /** Throws for a row that is not in the format. */
  private parse(text: string): DaysRow {
    const row = JSON.parse(text) as DaysRow;
    if (row?.v !== 1 || !Array.isArray(row.svc) || typeof row.slots !== 'object' || row.slots === null) throw new Error('arrival-days-row-invalid');
    return row;
  }
  /** Read, change and write one row. A full or unreadable row stays as it is and is counted; it never holds up the others.
   *  Returns how many arrivals are new, or undefined when the row could not take the change. */
  private change(id: RowId, counters: DaysCounters, edit: (row: DaysRow) => { changed: boolean; fresh: number }): number | undefined {
    const before = this.body(id);
    let row: DaysRow, slots: number, result: { changed: boolean; fresh: number };
    try {
      row = before === undefined ? emptyDaysRow() : this.parse(before);
      slots = Object.keys(row.slots).length;
      result = edit(row);
    } catch { counters.unreadableRows++; return undefined; }
    if (!result.changed) return 0;
    const text = JSON.stringify(row), size = bytesOf(text);
    if (size > MAX_ROW_BYTES) { counters.refusedRowLimit += result.fresh; return undefined; }
    this.storage.sql.exec('INSERT INTO dale_arrival_days(route,direction,hour,month,body) VALUES(?,?,?,?,?) ON CONFLICT(route,direction,hour,month) DO UPDATE SET body=excluded.body',
      id.route, id.direction, id.hour, id.month, text);
    if (before === undefined) counters.rows++;
    counters.bytes += size - (before === undefined ? 0 : bytesOf(before));
    counters.slots += Object.keys(row.slots).length - slots;
    counters.arrivals += result.fresh;
    return result.fresh;
  }
  /** A date row that cannot be read counts as absent: noting that date's schedule again rebuilds it. */
  private date(date: string): { done: boolean; row: DateRow } | undefined {
    const found = this.storage.sql.exec('SELECT done,body FROM dale_arrival_dates WHERE date=?', date).toArray()[0];
    if (!found) return undefined;
    try {
      const row = JSON.parse(String(found.body)) as DateRow;
      return row?.v === 1 && typeof row.types === 'object' && row.types !== null ? { done: Number(found.done) > 0, row } : undefined;
    } catch { return undefined; }
  }
  /** `done` is 0 while stop times are still to be noted, 1 when all are, and 2 when a row could not take its share. */
  private saveDate(date: string, done: boolean, row: DateRow, counters: DaysCounters) {
    const before = this.storage.sql.exec('SELECT body FROM dale_arrival_dates WHERE date=?', date).toArray()[0], text = JSON.stringify(row);
    counters.bytes += bytesOf(text) - (before ? bytesOf(String(before.body)) : 0);
    this.storage.sql.exec('INSERT INTO dale_arrival_dates(date,done,body) VALUES(?,?,?) ON CONFLICT(date) DO UPDATE SET done=excluded.done,body=excluded.body', date, done ? (row.gaps ? 2 : 1) : 0, text);
  }
}
