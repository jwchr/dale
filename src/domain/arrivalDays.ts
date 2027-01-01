// Arrival history kept by day (docs/plans/2026-12-25-arrival-history-by-day.md): every measured arrival stays separate,
// with its date and how it was measured, next to the dates its stop time was scheduled. Pure: storage is the Worker's.
import { addToCell, cellId, dayTypeOf, MAX_EARLY_SECONDS, MAX_LATE_SECONDS, officialSeconds, ranOn, type ArrivalEvent, type ConfidenceCell, type ConfidenceKey, type ServiceDayType } from './arrivalConfidence';
import { onCorridorLine } from './corridor';
import { tripTimeAt } from './schedule';
import { addDays, parseYmd, serviceTimeToInstant, validServiceDate } from './time';
import { TERMINAL_ARRIVALS } from './terminalArrival';
import type { Dataset, Trip } from './types';

/**
 * How an arrival was measured: NJ Transit's own stopped-at sample, when the bus reached Port Authority's entrance
 * (`terminalArrival.ts`), and Dale's GPS estimate (version 1). Best first. With the entrance rule off its times rank last,
 * so a replay of the archive puts back every arrival one of them had replaced.
 */
export const ARRIVAL_METHODS: readonly ArrivalMethod[] = TERMINAL_ARRIVALS ? ['s', 't', 'g'] : ['s', 'g', 't'];
export type ArrivalMethod = 's' | 't' | 'g';
/** One arrival in a slot. `second` is the scheduled second of the slot's minute, `gapSeconds` the time since the earlier sample. */
export interface DayArrival { day: number; method: ArrivalMethod; second: number; delaySeconds: number; gapSeconds?: number }
/** [packed arrivals in date order, then per service its index in `svc` and the days it was scheduled (bit 0 is the 1st)]. */
export type SlotBody = [arrivals: string, ...scheduled: number[]];
/** One route, direction, scheduled hour and month. Slots are keyed like the old cells: `schedMinute|stopId`. */
export interface DaysRow { v: 1; svc: string[]; slots: Record<string, SlotBody> }
export const emptyDaysRow = (): DaysRow => ({ v: 1, svc: [], slots: {} });
export const daysRowId = (key: Omit<ConfidenceKey, 'dayType'>, serviceDate: string) =>
  ({ route: key.route, direction: key.direction, hour: Math.floor(key.schedMinute / 60), month: serviceDate.slice(0, 6) });

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_';
/** day, method, second, 3 digits of delay, 3 digits of gap. Fixed width, so a slot is searched without unpacking it. */
const WIDTH = 9, NO_GAP = 64 ** 3 - 1;
const pack = (n: number) => DIGITS[n >> 12]! + DIGITS[(n >> 6) & 63]! + DIGITS[n & 63]!;
const unpack = (text: string, at: number) => (DIGITS.indexOf(text[at]!) << 12) | (DIGITS.indexOf(text[at + 1]!) << 6) | DIGITS.indexOf(text[at + 2]!);
const inRange = (n: number, from: number, to: number) => Number.isInteger(n) && n >= from && n <= to;

export function packArrival(a: DayArrival): string {
  if (!inRange(a.day, 1, 31) || !ARRIVAL_METHODS.includes(a.method) || !inRange(a.second, 0, 59) || !inRange(a.delaySeconds, -MAX_EARLY_SECONDS, MAX_LATE_SECONDS))
    throw new RangeError('arrival outside the format');
  // A gap of three days bounds nothing, so it is kept as "not known".
  const gap = a.gapSeconds !== undefined && inRange(a.gapSeconds, 0, NO_GAP - 1) ? a.gapSeconds : NO_GAP;
  return DIGITS[a.day]! + a.method + DIGITS[a.second]! + pack(a.delaySeconds + MAX_EARLY_SECONDS) + pack(gap);
}
/** The arrival as a row gives it back: a gap that is not kept is gone. */
export const asStored = (a: DayArrival): DayArrival => unpackArrival(packArrival(a), 0);
function unpackArrival(text: string, at: number): DayArrival {
  const gap = unpack(text, at + 6);
  return { day: DIGITS.indexOf(text[at]!), method: text[at + 1] as ArrivalMethod, second: DIGITS.indexOf(text[at + 2]!),
    delaySeconds: unpack(text, at + 3) - MAX_EARLY_SECONDS, ...(gap === NO_GAP ? {} : { gapSeconds: gap }) };
}

/** Which of two arrivals of one slot and date is kept. Negative keeps `a`; 0 means they are the same entry. */
export function compareArrivals(a: DayArrival, b: DayArrival): number {
  return ARRIVAL_METHODS.indexOf(a.method) - ARRIVAL_METHODS.indexOf(b.method)
    || (a.second + a.delaySeconds) - (b.second + b.delaySeconds)
    || a.second - b.second
    || (a.gapSeconds ?? NO_GAP) - (b.gapSeconds ?? NO_GAP);
}

/** Note that a service ran this slot's stop time on a day. Creates the slot. False when it was already noted. */
export function addScheduled(row: DaysRow, slot: string, service: string, day: number): boolean {
  let index = row.svc.indexOf(service);
  if (index < 0) index = row.svc.push(service) - 1;
  const body = row.slots[slot] ??= [''], bit = 1 << (day - 1);
  for (let i = 1; i < body.length; i += 2) {
    if (body[i] !== index) continue;
    const days = body[i + 1] as number;
    if (days & bit) return false;
    body[i + 1] = days | bit;
    return true;
  }
  body.push(index, bit);
  return true;
}

/** Add one measured arrival, with its scheduled day. The kept entry never depends on the order. False when nothing changed. */
export function addArrival(row: DaysRow, slot: string, service: string, arrival: DayArrival): boolean {
  const entry = packArrival(arrival), noted = addScheduled(row, slot, service, arrival.day);
  const body = row.slots[slot]!, text = body[0];
  let at = 0;
  while (at < text.length && DIGITS.indexOf(text[at]!) < arrival.day) at += WIDTH;
  const same = at < text.length && text[at] === entry[0];
  // Compared as stored, so a gap that is not kept can never make two equal entries differ.
  if (same && compareArrivals(unpackArrival(entry, 0), unpackArrival(text, at)) >= 0) return noted;
  body[0] = text.slice(0, at) + entry + text.slice(same ? at + WIDTH : at);
  return true;
}

/** How many of a slot's arrivals were timed at Port Authority's entrance. */
export function entrancesIn(body: DaysRow['slots'][string] | undefined): number {
  let n = 0;
  for (let at = 1; at < (body?.[0].length ?? 0); at += WIDTH) if (body![0][at] === 't') n++;
  return n;
}

/** Where a measured arrival goes. Undefined for an event without its schedule details (`arrivalEvents` always gives them). */
export function dayArrivalOf(e: ArrivalEvent): { slot: string; service: string; arrival: DayArrival } | undefined {
  if (e.serviceId === undefined || e.schedSecond === undefined || e.how === undefined) return undefined;
  return { slot: cellId(e.key), service: e.serviceId, arrival: { day: +e.serviceDate.slice(6), method: e.how === 'stop-call' ? 's' : e.how === 'terminal' ? 't' : 'g',
    second: e.schedSecond, delaySeconds: e.delaySeconds, ...(e.windowSeconds !== undefined ? { gapSeconds: e.windowSeconds } : {}) } };
}

/** The stop times of one line on one service date that could have been measured, by the same rules as `arrivalEvents`. */
export interface LineSchedule {
  line: string;
  /** Per direction and hour: each slot with the services that ran it. A slot can repeat. */
  rows: { direction: 0 | 1; hour: number; slots: [slot: string, service: string][] }[];
  types: Record<string, ServiceDayType>;
  /** When the last of these stop times was scheduled. */
  lastAt: number; stopTimes: number;
}
/** Every corridor line with a trip on that date, by name. Empty when this schedule does not cover the date. */
export function linesOn(ds: Dataset, serviceDate: string): { line: string; trips: Trip[] }[] {
  const lines = new Map<string, Trip[]>(), routes = new Map(ds.routes.map(r => [r.id, r.shortName]));
  const lineOf = new Map(ds.patterns.map(p => [p.id, routes.get(p.routeId)]));
  for (const trip of ds.trips) {
    const line = lineOf.get(trip.patternId);
    if (line === undefined || !onCorridorLine(line) || !ranOn(ds, trip, serviceDate)) continue;
    const trips = lines.get(line);
    if (trips) trips.push(trip); else lines.set(line, [trip]);
  }
  return [...lines].map(([line, trips]) => ({ line, trips })).sort((a, b) => (a.line < b.line ? -1 : 1));
}
export function lineSchedule(ds: Dataset, serviceDate: string, { line, trips }: { line: string; trips: readonly Trip[] }): LineSchedule {
  const patterns = new Map(ds.patterns.map(p => [p.id, p])), rows = new Map<string, LineSchedule['rows'][number]>();
  const types: LineSchedule['types'] = {};
  let lastAt = 0, stopTimes = 0;
  for (const trip of trips) {
    const pattern = patterns.get(trip.patternId)!, direction = pattern.directionId;
    types[trip.serviceId] ??= dayTypeOf(ds.calendars[trip.serviceId]!, serviceDate);
    let last = -1;
    pattern.stopIds.forEach((stopId, i) => {
      const seconds = officialSeconds(trip, i);
      if (seconds === undefined) return;
      const schedMinute = Math.floor(seconds / 60), hour = Math.floor(schedMinute / 60), id = `${direction}|${hour}`;
      let row = rows.get(id);
      if (!row) rows.set(id, row = { direction, hour, slots: [] });
      row.slots.push([`${schedMinute}|${stopId}`, trip.serviceId]); stopTimes++; last = i;
    });
    if (last >= 0) lastAt = Math.max(lastAt, tripTimeAt(ds, trip, serviceDate, last));
  }
  return { line, rows: [...rows.values()], types, lastAt, stopTimes };
}

/** One slot of one month, unpacked. `services` maps each scheduled day to the service that counts: the first by name. */
export interface SlotMonth { month: string; arrivals: DayArrival[]; services: Map<number, string> }
/** Undefined for anything malformed: the answer is then "unavailable", never a guess. */
export function readSlot(month: string, svc: unknown, body: unknown): SlotMonth | undefined {
  if (!validServiceDate(`${month}01`) || !Array.isArray(svc) || !svc.every(s => typeof s === 'string') || new Set(svc).size !== svc.length) return undefined;
  if (!Array.isArray(body) || typeof body[0] !== 'string' || body.length % 2 !== 1 || body[0].length % WIDTH) return undefined;
  const text = body[0], [y, m] = parseYmd(`${month}01`), last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const services = new Map<number, string>(), seen = new Set<number>();
  for (let i = 1; i < body.length; i += 2) {
    const index: unknown = body[i], days: unknown = body[i + 1];
    if (typeof index !== 'number' || typeof days !== 'number' || !inRange(index, 0, svc.length - 1) || seen.has(index) || !inRange(days, 1, 2 ** last - 1)) return undefined;
    seen.add(index);
    const name = svc[index] as string;
    for (let day = 1; day <= last; day++) {
      if (!(days & (1 << (day - 1)))) continue;
      const other = services.get(day);
      if (other === undefined || name < other) services.set(day, name);
    }
  }
  const arrivals: DayArrival[] = [];
  for (let at = 0; at < text.length; at += WIDTH) {
    for (let i = 0; i < WIDTH; i++) if (!DIGITS.includes(text[at + i]!)) return undefined;
    const a = unpackArrival(text, at);
    if (!ARRIVAL_METHODS.includes(a.method) || a.second > 59 || a.delaySeconds > MAX_LATE_SECONDS || !services.has(a.day) || a.day <= (arrivals.at(-1)?.day ?? 0)) return undefined;
    arrivals.push(a);
  }
  return { month, arrivals: TERMINAL_ARRIVALS ? arrivals : arrivals.filter(a => a.method !== 't'), services };
}

export type DayTypeLookup = (serviceDate: string, service: string) => ServiceDayType | undefined;
/** Whether a service date counts for the question asked (`comparableDays.ts`). */
export type DateRule = (serviceDate: string) => boolean;
const everyDate: DateRule = () => true;
const dateOf = (month: string, day: number) => month + String(day).padStart(2, '0');

const dayStarts = new Map<string, number>();
/** The instant service second 0 of a date stands for. Kept, because a comparison asks for the same few dates millions of times. */
function dayStart(serviceDate: string, timeZone: string): number {
  const id = `${serviceDate}|${timeZone}`;
  let start = dayStarts.get(id);
  if (start === undefined) {
    if (dayStarts.size >= 1000) dayStarts.clear();
    dayStarts.set(id, start = serviceTimeToInstant(serviceDate, 0, timeZone));
  }
  return start;
}
/**
 * The same cell the old table held for one day type, built from the days. 'unavailable' when a date has no known day type;
 * undefined when nothing was measured. The arrival time is the scheduled time plus the delay, to the second.
 */
export function cellFromDays(months: readonly SlotMonth[], key: ConfidenceKey, typeOf: DayTypeLookup, timeZone: string, counts: DateRule = everyDate): ConfidenceCell | undefined | 'unavailable' {
  let cell: ConfidenceCell | undefined;
  for (const { month, arrivals, services } of months) for (const a of arrivals) {
    const serviceDate = dateOf(month, a.day);
    if (!counts(serviceDate)) continue;
    const type = typeOf(serviceDate, services.get(a.day)!);
    if (!type) return 'unavailable';
    if (type !== key.dayType) continue;
    const arrivedAt = dayStart(serviceDate, timeZone) + (key.schedMinute * 60 + a.second + a.delaySeconds) * 1000;
    cell = addToCell(cell, { key, serviceDate, arrivedAt, delaySeconds: a.delaySeconds, ...(a.gapSeconds !== undefined ? { windowSeconds: a.gapSeconds } : {}) });
  }
  return cell;
}

/** "Measured on N of the last M scheduled days" looks back this many service dates. */
export const SCHEDULED_SPAN_DAYS = 60;
export interface ScheduledDays { measured: number; scheduled: number; from: string; to: string }
/**
 * On how many dates of this day type the stop time was scheduled, and on how many of those it was measured. `to` is the
 * last finished service date and `since` the first date the history covers. The span starts after the newest date
 * whose schedule is missing, so one old gap never hides the line for good. A date that does not count for the question is
 * in neither number, and its missing schedule cuts nothing off.
 */
export function scheduledDays(months: readonly SlotMonth[], dayType: ServiceDayType, typeOf: DayTypeLookup,
  { since, to, missing, counts = everyDate }: { since: string; to: string; missing: Iterable<string>; counts?: DateRule }): ScheduledDays | undefined {
  let from = addDays(to, 1 - SCHEDULED_SPAN_DAYS);
  if (since > from) from = since;
  for (const date of missing) if (date >= from && date <= to && counts(date)) from = addDays(date, 1);
  if (from > to) return undefined;
  let measured = 0, scheduled = 0;
  for (const { month, arrivals, services } of months) {
    const days = new Set(arrivals.map(a => a.day));
    for (const [day, service] of services) {
      const date = dateOf(month, day);
      if (date < from || date > to || !counts(date)) continue;
      const type = typeOf(date, service);
      if (!type) return undefined;
      if (type !== dayType) continue;
      scheduled++;
      if (days.has(day)) measured++;
    }
  }
  return scheduled ? { measured, scheduled, from, to } : undefined;
}
