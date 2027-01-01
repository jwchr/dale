// The arrival history kept by day (docs/plans/2026-12-25-arrival-history-by-day.md), beside the older per-day-type counts.
// Every measured arrival stays separate, next to the dates its stop time was scheduled. The owner of these tables is
// ArrivalConfidence: it reserves the writes, opens the transaction and keeps the counters. No vehicle or trip ID,
// coordinate or raw sample is stored here. Rows are read, changed and written one at a time to keep memory small.
import { addArrival, addScheduled, cellFromDays, daysRowId, dayArrivalOf, emptyDaysRow, entrancesIn, lineSchedule, linesOn, readSlot, scheduledDays, SCHEDULED_SPAN_DAYS,
  type DateRule, type DayArrival, type DaysRow, type DayTypeLookup, type SlotMonth } from '../src/domain/arrivalDays';
import { checkArrival, compareHour, type HourRows, type OldNew, type ReplayCheck } from '../src/domain/arrivalDaysCompare';
import { cellId, isoDate, MAX_LATE_SECONDS, type ArrivalEvent, type ConfidenceCell, type ConfidenceKey, type MeasuredDays, type ServiceDayType } from '../src/domain/arrivalConfidence';
import { addDays, localYmd } from '../src/domain/time';
import type { Dataset } from '../src/domain/types';
import type { HistoryStorage } from './history-journal';

/** A row of either table stops growing here. */
export const MAX_ROW_BYTES = 1_000_000;
/** One step of noting a date's schedule covers whole lines until it has at least this many stop times. */
export const NOTE_STOP_TIMES = 8_000;
/** One step of comparing both histories covers at most this many hours, and stops once it has read about this much. */
export const COMPARE_HOURS = 8, COMPARE_BYTES = 1_000_000;
/** Route, direction and hour. */
export type HourPlace = [route: string, direction: number, hour: number];
export interface DaysCounters {
  rows: number; slots: number; arrivals: number; bytes: number;
  /** Arrivals a full row could not take. They stay in the archive for a replay. */
  refusedRowLimit: number;
  /** Times a row could not be read and was left as it was. */
  unreadableRows: number;
  /** Times noting a date's schedule failed. It is tried again an hour later. */
  noteFailures: number;
  /** The first service date with a measured arrival, by line. Dale saved some lines later than others. */
  since?: Record<string, string>;
  /** Trips timed at Port Authority's entrance, for the newest dates: the real-data check sees them stop. */
  atTerminal?: Record<string, number>;
}
const TERMINAL_DATES = 8;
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

/** Throws for an old row that is not in the format, as `ArrivalConfidence` does. */
function oldCells(text: string): Record<string, ConfidenceCell> {
  const row = JSON.parse(text) as { v?: unknown; cells?: Record<string, ConfidenceCell> | null };
  if (row?.v !== 1 || typeof row.cells !== 'object' || row.cells === null) throw new Error('confidence-row-invalid');
  return row.cells;
}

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
    const timed: Record<string, number> = {};
    for (const { id, arrivals } of batch.rows.values()) {
      const entrances: string[] = [], saved = this.change(id, counters, row => {
        let changed = false, fresh = 0;
        for (const a of arrivals) {
          const before = row.slots[a.slot]?.[0].length ?? 0, known = entrancesIn(row.slots[a.slot]);
          if (!addArrival(row, a.slot, a.service, a.arrival)) continue;
          changed = true;
          if (row.slots[a.slot]![0].length > before) fresh++;
          // Also when it takes the place of a GPS arrival at the last stop: nothing is added then, but the trip is timed.
          if (entrancesIn(row.slots[a.slot]) > known) entrances.push(id.month + String(a.arrival.day).padStart(2, '0'));
        }
        return { changed, fresh };
      });
      if (saved === undefined) continue; // a row that could not take them
      added += saved;
      for (const date of entrances) timed[date] = (timed[date] ?? 0) + 1;
    }
    if (Object.keys(timed).length) {
      const all: Record<string, number> = { ...counters.atTerminal };
      for (const [date, n] of Object.entries(timed)) all[date] = (all[date] ?? 0) + n;
      counters.atTerminal = Object.fromEntries(Object.entries(all).sort(([a], [b]) => (a < b ? 1 : -1)).slice(0, TERMINAL_DATES));
    }
    const since = counters.since ??= {};
    for (const { id, arrivals } of batch.rows.values()) for (const { arrival } of arrivals) {
      const date = id.month + String(arrival.day).padStart(2, '0');
      if (!(since[id.route]! <= date)) since[id.route] = date;
    }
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
   * and with `recheck` a finished one too. No schedule (null) stands for one that cannot be read: it notes no line.
   * The earlier schedule's stop times stay: the date was scheduled under both.
   */
  nextStep(ds: Dataset | null, context: string, date: string, recheck = false, incomplete = false): DateStep | 'done' | 'not-covered' {
    const found = this.date(date);
    // A date marked complete before another of its schedules proved unreadable is not, also when no line is left to note.
    const reopened: DateStep | undefined = found?.done && incomplete && !found.row.gaps
      ? { date, context: found.row.context ?? context, rows: [], types: {}, lastAt: 0, after: found.row.after ?? '', done: true, incomplete } : undefined;
    if (found?.done && !(recheck && found.row.context !== context)) return reopened ?? 'done';
    const lines = ds ? linesOn(ds, date) : [];
    if (!ds || !lines.length) return reopened ?? 'not-covered';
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
  /**
   * Each replayed arrival against its own slot. `matched` gets the kept entries found, by service date. Two buses in one
   * slot at the same second are one entry, so `recent` holds the entries found lately. Returns the ones found now.
   */
  check(batch: DaysBatch, out: ReplayCheck, matched: Record<string, number>, recent: ReadonlySet<string>): string[] {
    const found = new Set<string>();
    for (const { id, arrivals } of batch.rows.values()) {
      const text = this.body(id);
      let row: DaysRow | undefined;
      try { row = text === undefined ? undefined : this.parse(text); } catch { out.different += arrivals.length; continue; }
      for (const { slot, arrival } of arrivals) {
        const result = checkArrival(row, id.month, slot, arrival);
        if (result !== 'same') { out[result]++; continue; }
        const date = id.month + String(arrival.day).padStart(2, '0'), entry = `${id.route}|${id.direction}|${date}|${slot}`;
        const again = recent.has(entry) || found.has(entry);
        found.add(entry);
        if (again) { out.kept++; continue; }
        out.same++;
        matched[date] = (matched[date] ?? 0) + 1;
      }
    }
    return [...found];
  }
  /**
   * The next hours of both histories side by side. Returns where to go on, or undefined when every hour is done. Reads only.
   */
  compare(after: HourPlace | undefined, timeZone: string, out: OldNew, arrivals: Record<string, number>): HourPlace | undefined {
    const typeOf = this.dayTypes(), from = after ?? ['', 0, 0];
    const next = this.storage.sql.exec(`SELECT route,direction,hour FROM dale_arrival_rows WHERE (route,direction,hour)>(?,?,?)
      UNION SELECT route,direction,hour FROM dale_arrival_days WHERE (route,direction,hour)>(?,?,?) ORDER BY route,direction,hour LIMIT ?`, ...from, ...from, COMPARE_HOURS).toArray();
    let bytes = 0;
    for (const [i, found] of next.entries()) {
      const place: HourPlace = [String(found.route), Number(found.direction), Number(found.hour)];
      const hour: HourRows = { route: place[0], direction: place[1] as 0 | 1, old: {}, months: [] };
      const old = this.storage.sql.exec('SELECT day_type,body FROM dale_arrival_rows WHERE route=? AND direction=? AND hour=?', ...place).toArray();
      const days = this.storage.sql.exec('SELECT month,body FROM dale_arrival_days WHERE route=? AND direction=? AND hour=? ORDER BY month', ...place).toArray();
      for (const r of [...old, ...days]) bytes += String(r.body).length;
      try {
        for (const r of old) hour.old[String(r.day_type) as ServiceDayType] = oldCells(String(r.body));
        for (const r of days) hour.months.push({ month: String(r.month), row: this.parse(String(r.body)) });
        compareHour(hour, typeOf, timeZone, out, arrivals);
      } catch { out.slots++; out.unavailable++; } // A row that cannot be read counts once and holds up no other hour.
      if (bytes >= COMPARE_BYTES || i === COMPARE_HOURS - 1) return place;
    }
    return undefined;
  }
  /**
   * The cells one card needs, in the old table's shape: the slot's own, or with `pool` every slot of that stop in the hour.
   * SQLite takes the slots out of the rows, so a whole row is never parsed here. Throws for anything it cannot read.
   */
  cells(key: ConfidenceKey, timeZone: string, pool: boolean, counts?: DateRule): Record<string, ConfidenceCell> {
    const typeOf = this.dayTypes(), out: Record<string, ConfidenceCell> = {};
    for (const [slot, months] of this.slots(key, pool)) {
      const cell = cellFromDays(months, { ...key, schedMinute: +slot.slice(0, slot.indexOf('|')) }, typeOf, timeZone, counts);
      if (cell === 'unavailable') throw new Error('arrival-days-type-unknown');
      if (cell) out[slot] = cell;
    }
    return out;
  }
  /** "Measured on N of the last M scheduled days" for one slot, up to the last date that ended before `finishedBy`. */
  scheduled(key: ConfidenceKey, finishedBy: number, since: string | undefined, timeZone: string, counts?: DateRule): MeasuredDays | undefined {
    if (since === undefined) return undefined;
    // An incomplete newest date counts as the last one too, so the span never ends quietly before it.
    const last = this.storage.sql.exec("SELECT MAX(date) AS date FROM dale_arrival_dates WHERE done>0 AND json_extract(body,'$.lastAt')<=?", finishedBy).toArray()[0]?.date;
    // With no schedule noted for the newest dates, "the last M days" would be old ones. One day may still be under way.
    if (typeof last !== 'string' || last < addDays(localYmd(finishedBy - 6 * 3600_000, timeZone), -2)) return undefined;
    // A line's first date is only partly saved, so the span starts after it.
    const first = addDays(since, 1), from = addDays(last, 1 - SCHEDULED_SPAN_DAYS), start = first > from ? first : from;
    const noted = new Set(this.storage.sql.exec('SELECT date FROM dale_arrival_dates WHERE done=1 AND date BETWEEN ? AND ?', start, last).toArray().map(r => String(r.date)));
    const missing: string[] = [];
    for (let date = start; date <= last; date = addDays(date, 1)) if (!noted.has(date)) missing.push(date);
    const found = scheduledDays(this.slots(key, false).get(cellId(key)) ?? [], key.dayType, this.dayTypes(), { since: first, to: last, missing, ...(counts ? { counts } : {}) });
    return found && found.scheduled > 0 ? { ...found, from: isoDate(found.from), to: isoDate(found.to) } : undefined;
  }
  /** Every arrival of a line at these stops that `use` takes, by service date, scheduled minute and the day's type. */
  arrivalsAt(route: string, direction: 0 | 1, stopIds: readonly string[], months: readonly string[],
    use: (serviceDate: string, dayType: ServiceDayType | undefined, schedMinute: number, delaySeconds: number) => void): void {
    const typeOf = this.dayTypes(), wanted = JSON.stringify(stopIds);
    // One month at a time, so SQLite never hands over more than one month's slots at once.
    for (const month of months) {
      const rows = this.storage.sql.exec(`SELECT json_extract(d.body,'$.svc') AS svc, s.key AS slot, s.value AS body FROM dale_arrival_days d, json_each(d.body,'$.slots') s
        WHERE d.route=? AND d.direction=? AND d.month=? AND substr(s.key,instr(s.key,'|')+1) IN (SELECT value FROM json_each(?))`, route, direction, month, wanted).toArray();
      for (const r of rows) {
        const read = readSlot(month, JSON.parse(String(r.svc)), JSON.parse(String(r.body))), slot = String(r.slot);
        if (!read) throw new Error('arrival-days-slot-invalid');
        for (const a of read.arrivals) {
          const date = month + String(a.day).padStart(2, '0');
          use(date, typeOf(date, read.services.get(a.day)!), +slot.slice(0, slot.indexOf('|')), a.delaySeconds);
        }
      }
    }
  }
  /** One slot, or every slot of the stop in that hour, month by month. */
  private slots(key: ConfidenceKey, pool: boolean): Map<string, SlotMonth[]> {
    const out = new Map<string, SlotMonth[]>(), id = cellId(key);
    const rows = this.storage.sql.exec(`SELECT d.month AS month, json_extract(d.body,'$.svc') AS svc, s.key AS slot, s.value AS body FROM dale_arrival_days d, json_each(d.body,'$.slots') s
      WHERE d.route=? AND d.direction=? AND d.hour=? AND ${pool ? "substr(s.key,instr(s.key,'|')+1)" : 's.key'}=? ORDER BY d.month`, key.route, key.direction, Math.floor(key.schedMinute / 60), pool ? key.stopId : id).toArray();
    for (const r of rows) {
      const read = readSlot(String(r.month), JSON.parse(String(r.svc)), JSON.parse(String(r.body))), slot = String(r.slot);
      if (!read) throw new Error('arrival-days-slot-invalid');
      const months = out.get(slot);
      if (months) months.push(read); else out.set(slot, [read]);
    }
    return out;
  }
  /** Each date's row is read once, when a slot first needs it. */
  private dayTypes(): DayTypeLookup {
    const known = new Map<string, Types | undefined>();
    return (date, service) => {
      if (!known.has(date)) known.set(date, this.date(date)?.row.types);
      const types = known.get(date);
      return types && Object.hasOwn(types, service) ? types[service] : undefined;
    };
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
