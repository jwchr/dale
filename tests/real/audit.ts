import { FEED_RULES } from '../../worker/data-checks';
import { ROOTS_PER_DAY, ROOTS_PER_MONTH } from '../../worker/earth';
import { LOOKS_PER_DAY } from '../../worker/road-ahead';
// Checks of what Dale says against NJ Transit's real files, tables and live feeds. Pure: the caller fetches. Every
// problem is one plain sentence with counts, lines and dates only, never a trip, a vehicle or a position, because the
// check's log is public. tests/unit/realDataAudit.test.ts plants each mistake these were written for.
import { dayTypeOf, type ServiceDayType } from '../../src/domain/arrivalConfidence';
import { CORRIDOR_LINES, corridorLine } from '../../src/domain/corridor';
import { byId } from '../../src/domain/datasetIndex';
import { RAW_QUIET_MS } from '../../src/domain/systemHealth';
import { isNjtHoliday, isNjtHolidayItself } from '../../src/domain/holidays';
import { tripNamesWrong } from '../../src/domain/holidayCorrections';
import { isServiceActive, tripTimeAt } from '../../src/domain/schedule';
import { addDays, localYmd, weekdayType } from '../../src/domain/time';
import type { Dataset } from '../../src/domain/types';
import type { HolidayTable, ServiceKind } from './holidayTables';

type Trip = Dataset['trips'][number];
const lineOf = (ds: Dataset, trip: Trip) => {
  const { patterns, routes } = byId(ds);
  return corridorLine(routes.get(patterns.get(trip.patternId)?.routeId ?? '')?.shortName);
};
const daysFrom = (from: string, days: number) => Array.from({ length: days }, (_, i) => addDays(from, i));
const list = (lines: Iterable<string>) => [...lines].sort().join(', ');

/** Every covered line's trips on a date, each as its direction and start time. */
export function serviceByLine(ds: Dataset, date: string): Map<string, string[]> {
  const rows = new Map<string, string[]>();
  for (const trip of ds.trips) {
    const calendar = ds.calendars[trip.serviceId], line = calendar && isServiceActive(calendar, date) ? lineOf(ds, trip) : undefined;
    if (!line) continue;
    const trips = rows.get(line) ?? [];
    trips.push(`${byId(ds).patterns.get(trip.patternId)!.directionId} ${trip.times[0]}`);
    rows.set(line, trips);
  }
  return rows;
}

/**
 * The same service, give or take a tenth of its trips: a holiday timetable adds a few late buses or runs a minute
 * slower, while a wrong kind of day differs by far more.
 */
export function sameService(a: readonly string[], b: readonly string[], allowed = 0.1): boolean {
  const left = new Map<string, number>();
  for (const trip of a) left.set(trip, (left.get(trip) ?? 0) + 1);
  let shared = 0;
  for (const trip of b) { const n = left.get(trip) ?? 0; if (n > 0) { shared++; left.set(trip, n - 1); } }
  return Math.max(a.length, b.length) - shared <= Math.max(a.length, b.length) * allowed;
}

/** Every one of an ordinary day's trips, and at most 15% more: New Year's Day 2027 is a Saturday plus the small-hours buses of the 128. */
export function plusExtras(ordinary: readonly string[], trips: readonly string[]): boolean {
  const left = [...trips];
  return ordinary.length > 0 && trips.length * 100 <= ordinary.length * 115
    && ordinary.every((trip) => { const at = left.indexOf(trip); if (at >= 0) left.splice(at, 1); return at >= 0; });
}

/**
 * The nearest ordinary (not holiday-listed) dates of each day type that the schedule reaches, later ones first: what a normal day looks like.
 * The Saturday and Sunday right beside the holiday come too, holiday weekend or not: NJ Transit may change its timetable
 * a week later, as on January 9, 2027, and then no later day has the holiday's own times.
 */
function ordinaryDays(ds: Dataset, holiday: string): Record<ServiceDayType, string[]> {
  const days: Record<ServiceDayType, string[]> = { weekday: [], saturday: [], sunday: [] };
  const near = [...daysFrom(addDays(holiday, 1), 28), ...daysFrom(addDays(holiday, -28), 28).reverse()];
  for (const date of near) if (covers(ds, date) && !isNjtHoliday(date) && days[weekdayType(date)].length < 2) days[weekdayType(date)].push(date);
  for (const date of [-3, -2, -1, 1, 2, 3].map((n) => addDays(holiday, n)))
    if (weekdayType(date) !== 'weekday' && covers(ds, date) && !isNjtHolidayItself(date) && !days[weekdayType(date)].includes(date)) days[weekdayType(date)].push(date);
  return days;
}

/** Lines whose service on a holiday is not the kind NJ Transit's table names. */
export function holidayTableProblems(ds: Dataset, date: string, table: HolidayTable): string[] {
  const service = serviceByLine(ds, date);
  const normal = Object.fromEntries(Object.entries(ordinaryDays(ds, date)).map(([type, dates]) => [type, dates.map((d) => serviceByLine(ds, d))])) as Record<ServiceDayType, Map<string, string[]>[]>;
  const listed = new Map(Object.entries(table.lines).flatMap(([kind, lines]) => lines!.split(' ').map((line) => [line, kind as ServiceKind] as const)));
  const problems: string[] = [], wrong = new Map<ServiceKind, string[]>(), noNormal = new Set<ServiceDayType>();
  const missing = CORRIDOR_LINES.filter((line) => !listed.has(line));
  if (missing.length) problems.push(`${date}: NJ Transit's table is not typed in for ${list(missing)}.`);
  for (const [line, kind] of listed) {
    if (kind !== 'none' && kind !== 'special' && !normal[kind].length) { noNormal.add(kind); continue; }
    const trips = service.get(line), like = (type: ServiceDayType, allowed?: number) => trips !== undefined && normal[type].some((day) => sameService(day.get(line) ?? [], trips, allowed) || (type !== 'weekday' && plusExtras(day.get(line) ?? [], trips)));
    // "Special" is its own timetable: it only has to run, and not be exactly an ordinary weekday left in by mistake.
    const right = kind === 'none' ? trips === undefined : kind === 'special' ? trips !== undefined && !like('weekday', 0) : like(kind);
    if (!right) wrong.set(kind, [...(wrong.get(kind) ?? []), line]);
  }
  for (const kind of noNormal) problems.push(`${date}: the schedule has no ordinary ${kind} to compare with.`);
  for (const [kind, lines] of wrong) problems.push(`${date}: NJ Transit's table says ${kind} service, Dale shows something else: ${list(lines)}.`);
  return problems;
}

/** Holidays in the next `days` days with no table to compare with. */
export function missingTables(tables: Readonly<Record<string, HolidayTable>>, today: string, days = 7): string[] {
  return daysFrom(today, days + 1).filter((date) => isNjtHolidayItself(date) && !tables[date])
    .map((date) => `${date} is a holiday within ${days} days: read NJ Transit's holiday bus table and type it into tests/real/holidayTables.ts.`);
}

/**
 * Days when most garages leave their usual timetable but one stays on it: how NJ Transit's file kept the Oradell
 * garage on weekday buses for Christmas 2026. The garage is the part of the service id before the first dash.
 * A date with a published table is checked line by line instead.
 */
export function garageLeftBehind(ds: Dataset, today: string, days: number, tables: Readonly<Record<string, HolidayTable>> = {}): string[] {
  const used = new Set(ds.trips.filter((trip) => lineOf(ds, trip)).map((trip) => trip.serviceId));
  const running = (date: string) => {
    const garages = new Map<string, string[]>();
    for (const id of [...used].sort()) if (ds.calendars[id] && isServiceActive(ds.calendars[id], date)) garages.set(id.split('-')[0]!, [...(garages.get(id.split('-')[0]!) ?? []), id]);
    return garages;
  };
  const problems: string[] = [];
  for (const date of daysFrom(today, days)) {
    if (tables[date]) continue;
    const usualDate = [7, 14, 21, 28, -7, -14].map((n) => addDays(date, n)).find((d) => !isNjtHoliday(d) && running(d).size > 0);
    if (!usualDate) continue;
    const now = running(date), usual = running(usualDate);
    if (now.size === 0) continue;
    const same = [...usual].filter(([garage, ids]) => ids.join() === now.get(garage)?.join()).map(([garage]) => garage);
    if (usual.size >= 3 && same.length > 0 && same.length * 3 <= usual.size) problems.push(`${date}: ${usual.size - same.length} of ${usual.size} garages leave their usual timetable but ${list(same)} stays on it.`);
  }
  return problems;
}

/** Whether the schedule reaches a date, from its calendars' ranges and the single dates they add. */
export function covers(ds: Dataset, date: string): boolean {
  const ends = Object.values(ds.calendars).flatMap((c) => [...(c.start <= c.end ? [c.start, c.end] : []), ...c.added]).sort();
  return ends.length > 0 && date >= ends[0]! && date <= ends.at(-1)!;
}

/** Dates whose buses Dale would file under the wrong kind of day, so their history looks empty and gate rules are wrong. */
export function dayTypeProblems(ds: Dataset, today: string, days: number, tables: Readonly<Record<string, HolidayTable>>, known: readonly string[] = []): string[] {
  const problems: string[] = [];
  for (const date of daysFrom(today, days)) {
    const kinds = tables[date]?.lines;
    // Only a holiday's table can say what it runs; without one there is nothing to compare with.
    if (isNjtHolidayItself(date) && !kinds) continue;
    const usual: ServiceDayType = !isNjtHolidayItself(date) ? weekdayType(date) : kinds?.saturday ? 'saturday' : kinds?.sunday ? 'sunday' : 'weekday';
    // One date can mix kinds (New Year's Eve 2026: 355 on Sunday service, the rest on weekday or special), so a line's own row decides.
    const listed = (line: string) => (['weekday', 'saturday', 'sunday'] as const).find((kind) => kinds?.[kind]?.split(' ').includes(line)) ?? usual;
    const tally = new Map<ServiceDayType, { trips: number; wrong: number; lines: Set<string> }>();
    for (const trip of ds.trips) {
      const calendar = ds.calendars[trip.serviceId];
      const line = calendar && isServiceActive(calendar, date) ? lineOf(ds, trip) : undefined;
      if (!calendar || !line || known.includes(`${date} ${line}`)) continue;
      const want = listed(line), t = tally.get(want) ?? { trips: 0, wrong: 0, lines: new Set<string>() };
      t.trips++;
      if (dayTypeOf(calendar, date) !== want) { t.wrong++; t.lines.add(line); }
      tally.set(want, t);
    }
    for (const [want, t] of tally) if (t.wrong > 0) problems.push(`${date}: ${t.wrong} of ${t.trips} ${want} buses are filed as something else: ${list(t.lines)}.`);
  }
  return problems;
}

/** Since when Dale's server has counted arrivals for a line (it began with three lines and added the rest in December). */
export const countedSince = (line: string) => ['163', '164', '165'].includes(line) ? '20261108' : '20261207';
/** How many ordinary days of one kind Dale has counted for a line. */
export const countedDays = (line: string, type: ServiceDayType, today: string) => {
  let days = 0;
  for (let date = countedSince(line); date < today; date = addDays(date, 1)) if (!isNjtHoliday(date) && weekdayType(date) === type) days++;
  return days;
};
export interface HistoryAnswer { line: string; dayType: ServiceDayType; ready: boolean }
/** A bus needs 5 counted days; two extra allow for days its bus was not seen. */
export const DAYS_FOR_HISTORY = 7;
/** Kinds of day counted long enough for a history, where most buses still say "not enough trips". */
export function historyProblems(answers: readonly HistoryAnswer[], today: string): string[] {
  const groups = new Map<string, HistoryAnswer[]>();
  for (const a of answers) if (countedDays(a.line, a.dayType, today) >= DAYS_FOR_HISTORY) {
    const key = `${a.dayType} buses counted since ${countedSince(a.line)}`;
    groups.set(key, [...(groups.get(key) ?? []), a]);
  }
  return [...groups].flatMap(([key, group]) => {
    const empty = group.filter((a) => !a.ready).length;
    return empty * 2 > group.length ? [`${empty} of ${group.length} ${key} say "not enough trips".`] : [];
  });
}

/** More than this early at a stop, and the bus was not on that trip yet: it was parked, or on its run before. */
const TOO_EARLY_MIN = 45;
type SeenTime = { evidence: { kind: string; minutesLate: number | null } | null } | null;
/** Buses "Earlier buses" shows as gone long before their trip could have got there (Dec 26, 2026: 150 to 170 min early). */
export function tooEarlyProblems(answers: readonly { line: string; items: readonly { stop: SeenTime; portAuthority: SeenTime }[] }[]): string[] {
  const lines = answers.filter((a) => a.items.some((bus) => [bus.stop, bus.portAuthority].some((t) =>
    t?.evidence && t.evidence.kind !== 'prediction' && (t.evidence.minutesLate ?? 0) < -TOO_EARLY_MIN))).map((a) => a.line);
  return lines.length ? [`Dale lists a bus as gone more than ${TOO_EARLY_MIN} minutes before its time on ${list([...new Set(lines)])}.`] : [];
}

const BUSY = 20;
/** Empty answers while the timetable has many buses out: "nothing wrong with nothing" once kept every live check green. */
export function emptyAnswerProblems(ds: Dataset, now: number, counts: { fleet?: number; shown?: number; earlier?: number }): string[] {
  const today = localYmd(now, ds.meta.timezone);
  let out = 0, gone = 0;
  for (const date of [addDays(today, -1), today]) for (const trip of ds.trips) {
    const calendar = ds.calendars[trip.serviceId];
    if (!calendar || !isServiceActive(calendar, date) || !lineOf(ds, trip)) continue;
    const start = tripTimeAt(ds, trip, date, 0), end = tripTimeAt(ds, trip, date, trip.times.length - 1);
    if (start <= now && now <= end) out++;
    // Long enough ago to be listed anywhere on its way, today.
    if (end < now - 30 * 60_000 && localYmd(start, ds.meta.timezone) === today) gone++;
  }
  const problems: string[] = [];
  if (out >= BUSY && counts.fleet === 0) problems.push(`The timetable has ${out} buses out on Dale's lines and the live map's feed has none.`);
  if (out >= BUSY && counts.shown === 0) problems.push(`The timetable has ${out} buses out on Dale's lines and Dale's trip screens show none.`);
  if (gone >= 10 * BUSY && counts.earlier === 0) problems.push(`${gone} buses have finished their trips today and Earlier buses lists none.`);
  return problems;
}

/** Lines where NJ Transit's all-bus feed has buses on the road and Dale's trip screens show few of them. */
export function hiddenBusProblems(fleetRoutes: readonly string[], shownRoutes: readonly string[]): string[] {
  const count = (routes: readonly string[]) => {
    const lines = new Map<string, number>();
    for (const route of routes) { const line = corridorLine(route); if (line) lines.set(line, (lines.get(line) ?? 0) + 1); }
    return lines;
  };
  const fleet = count(fleetRoutes), shown = count(shownRoutes);
  const total = [...fleet.values()].reduce((a, b) => a + b, 0);
  const seen = [...fleet].reduce((sum, [line, n]) => sum + Math.min(n, shown.get(line) ?? 0), 0);
  const problems: string[] = [];
  if (total >= 8 && seen * 3 < total * 2) problems.push(`NJ Transit's all-bus feed has ${total} buses on Dale's lines; Dale's trip screens show ${seen} of them.`);
  const gone = [...fleet].filter(([line, n]) => n >= 3 && !shown.has(line)).map(([line]) => line);
  if (gone.length) problems.push(`NJ Transit has 3 or more buses out on ${list(gone)} and Dale shows none.`);
  return problems;
}

/** Lines whose posted gates the app's own reader leaves out. NJ Transit names the wrong buses for a whole garage on some
 * holidays; only those may be missing. On Christmas Day 2026 they hid every line's gates. */
export function lostGateProblems(ds: Dataset, posted: readonly string[], read: readonly string[]): string[] {
  const kept = new Set(read), lost = new Map<string, number>();
  for (const id of posted) {
    const at = id.lastIndexOf('@'), trip = byId(ds).trips.get(id.slice(0, at));
    if (kept.has(id) || trip && tripNamesWrong(trip.serviceId, id.slice(at + 1))) continue;
    const line = trip && lineOf(ds, trip) || 'other lines';
    lost.set(line, (lost.get(line) ?? 0) + 1);
  }
  const total = [...lost.values()].reduce((a, b) => a + b, 0);
  return total ? [`Dale leaves out ${total} of ${posted.length} gates NJ Transit has posted (${list(lost.keys())}).`] : [];
}

/** From /v1/collection and /v1/transit-trouble: whether saving and the nightly Stats job still move. */
export interface JobHealth {
  collection?: { lastSuccessAt?: number | null };
  transitTrouble?: { lastSuccessAt?: number | null };
  running?: { lastCompletedDate?: string };
}
const MINUTE = 60_000, HOUR = 60 * MINUTE;
/** Jobs that stopped without an error (Stats sat on one day, spending its reads, and only a person looking found it). */
export function stuckJobProblems(health: JobHealth, now: number): string[] {
  const since = (at: number | null | undefined) => at ? now - at : Infinity;
  const ago = (ms: number) => ms === Infinity ? 'yet' : `for ${Math.floor(ms / HOUR)} hours`;
  const problems: string[] = [];
  const saving = since(health.collection?.lastSuccessAt), stats = since(health.transitTrouble?.lastSuccessAt);
  if (saving > 30 * MINUTE) problems.push(saving === Infinity ? 'Dale has no saved bus answer.' : `Dale has not saved a bus answer in ${Math.floor(saving / MINUTE)} minutes.`);
  // Stats finishes one day a night, so 36 hours without one means it is stuck. The newest finished day says whether it
  // keeps up; the day being worked on does not, because a job that has caught up goes back to repair old days.
  if (stats > 36 * HOUR) problems.push(`Stats has not finished a day ${ago(stats)}.`);
  const newest = health.running?.lastCompletedDate;
  if (newest && now - Date.parse(`${newest}T00:00:00Z`) > 6 * 24 * HOUR) problems.push(`The newest finished Stats day is ${newest}.`);
  return problems;
}

/** What /v1/collection says about space and dropped work. Only the fields read here. */
export interface LimitHealth {
  collection?: { reason?: string; bytes?: number; byteLimit?: number; databaseBytes?: number; databaseByteLimit?: number;
    reservedWrites?: number; dailyWriteReservationLimit?: number;
    dataChecks?: { flags?: string[] };
    rawArchive?: { reason?: string; missing?: number; stuck?: number; lastSavedAt?: number | null; hoursUTC?: unknown[] };
    archive?: { reason?: string; reservedBytes?: number; rawByteLimit?: number; classAReserved32Days?: number; rawClassALimit32Days?: number;
      classBReserved32Days?: number; rawClassBLimit32Days?: number } };
  arrivalConfidence?: { reason?: string; bytes?: number; byteLimit?: number; refusedRowLimit?: number; possibleGaps?: number; failures?: number;
    leftOutDates?: number; unknownDates?: number;
    days?: { refusedRowLimit?: number; unreadableRows?: number; incompleteDates?: number; noteFailures?: number; atTerminal?: Record<string, number> } };
  transitTrouble?: { reason?: string; coverage?: { polls?: number; predictionOmissions?: number; status?: string; archiveGaps?: number } | null;
    budget?: Partial<Record<BudgetCounter, number>> & { limits?: Partial<Record<BudgetCounter, number>> };
    scratch?: { peakBytes?: number; byteLimit?: number }; ghostPendingDate?: string | null; ghostOldDate?: string | null; ghostOldSince?: number | null;
    ghostDaysSkipped?: { date: string; reason: string; retriedAt?: number; againAt?: number; at?: number }[];
    ghostRecountsDropped?: { date: string; reason: string; at: number; againAt?: number }[] };
  trainLateness?: { countedDays?: number; newestCountedDay?: string | null };
  estimateScore?: { countedDays?: number; newestCountedDay?: string | null; leftOut?: { day: string; reason: string }[] };
  gates?: { enabled?: boolean; routes?: { state?: string }[] };
  status?: { updateDiagnostics?: { trimmedUpdates?: number } };
  pabtGates?: { truncated?: boolean };
  latest?: { sources?: { omitted?: number }[] };
  fleet?: { omitted?: number };
  limits?: {
    lastBoardIndexFailureAt?: number | null;
    lastBoardUnansweredAt?: number | null;
    earlierBuses?: { lastSuccessAt?: number | null; lastRefusal?: Refusal | null };
    droppedBatches?: { count: number; lastAt: number | null };
    roadTimes?: { lastRefusal?: Refusal | null; unavailable?: boolean };
    earth?: { month?: number; day?: number; unavailable?: boolean };
    roadAhead?: { day?: number; unavailable?: boolean };
    lastLimit?: (Refusal & { job: string }) | null;
  };
}
type Refusal = { reason: string; at: number };
type BudgetCounter = 'steps' | 'sqlWritesReserved' | 'classAReserved' | 'classBReserved';
const BUDGET_NAMES: Record<BudgetCounter, string> = {
  steps: 'Stats’ daily step allowance', sqlWritesReserved: 'Stats’ daily database write allowance',
  classAReserved: 'Stats’ daily archive listing and write allowance', classBReserved: 'Stats’ daily archive read allowance',
};
/** Raw answers lost before the backups went live on Dec 12, 2026. They cannot come back; any more is news. */
export const LOST_BEFORE_BACKUPS = 110;
const LIMIT_WARNING = 0.8;
/** The one known gap as of Dec 25, 2026. */
const KNOWN_ARRIVAL_GAPS = 1;
/** What each saving job says when a limit stopped it (`reason` in worker/history-journal.ts, raw-archive.ts, history-archive.ts,
 *  arrival-confidence.ts and transit-trouble.ts). Any other reason named after a limit is reported as it stands. */
const STOPPED: Record<string, string> = { 'read-failed': 'what it saved before could not be read', 'payload-limit': 'the newest answer was too large', 'storage-limit': 'its space is full', 'context-limit': 'finding the saved schedule hit a read, time or size limit',
  'quota-paused': 'the day\'s database writes ran out', 'sql-budget': 'the day\'s database writes ran out', 'sql-write-budget': 'the day\'s database writes ran out', 'write-budget': 'the day\'s database writes ran out',
  'step-limit': 'its work allowance for the day ran out', 'r2-budget': 'its archive reads or writes ran out', 'free-operation-budget': 'its archive reads or writes ran out', 'free-storage-budget': 'the archive is full' };
/** Why a day's ghost-bus count was given up, for the reasons that are Dale's own doing (`ghostSkippedDays` in worker/transit-trouble.ts). */
const GHOST_GIVEN_UP: Record<string, string> = { 'storage-limit': 'its space was full', 'archive-timeout': 'reading the archive took too long', 'rollup-invalid': 'the saved count did not check out',
  'prior-rollup-pending': 'the count for the day before was still unfinished',
  'schedule-context-unavailable': 'the saved schedule for that day could not be read, or two schedules of that day plan different trips',
  'context-limit': 'finding the saved schedule hit a read, time or size limit',
  'archive-errors': 'the archive kept failing', 'boards-expired': 'the gate boards it needs were no longer kept' };
/** Reasons `refillGhost` in worker/transit-trouble.ts gives one more try. */
const GHOST_TRIED_AGAIN = new Set(['prior-rollup-pending', 'storage-limit', 'context-limit']);
/** Workers before this time skipped every day with a schedule switch, so `refillGhost` gives such a day one try too. */
const SCHEDULES_COMPARED_SINCE = Date.parse('2026-12-26T08:00:00Z');
/** The server takes a timetable of at most 16 MB; a bigger one is refused, and Dale would stay on the old one until it runs out. */
export const TIMETABLE_BYTES = 16_000_000;
export const timetableRoom = (bytes: number): string[] => bytes >= TIMETABLE_BYTES * LIMIT_WARNING
  ? [`NJ Transit's timetable: ${Math.floor(bytes / TIMETABLE_BYTES * 100)}% of the size the server can take.`] : [];

/**
 * Dale times 81 to 84% of an ordinary weekday's scheduled trips into Port Authority. About 20 points of that are buses that go silent
 * on the ramps, so under 70% those no longer count: the ramps have moved, or the GPS has changed.
 */
export const TERMINAL_SHARE = 0.7;
/**
 * Yesterday's trips timed at Port Authority's entrance (D148), on an ordinary weekday. Nothing is said about the days before the first whole one:
 * an earlier date in the count proves nothing, since the archive's past days are counted there too.
 * No count at all is a count of none.
 */
export const TERMINAL_SINCE = '20270104';
export function terminalProblems(ds: Dataset, timed: Record<string, number> | undefined, now: number, since = TERMINAL_SINCE): string[] {
  const date = addDays(localYmd(now - 6 * 3600_000, ds.meta.timezone), -1);
  if (weekdayType(date) !== 'weekday' || isNjtHoliday(date) || date < since) return [];
  const { patterns, stops } = byId(ds);
  const trips = ds.trips.filter(trip => {
    const calendar = ds.calendars[trip.serviceId];
    return calendar && isServiceActive(calendar, date) && lineOf(ds, trip) && stops.get(patterns.get(trip.patternId)?.stopIds.at(-1) ?? '')?.terminal === 'PABT';
  }).length;
  const found = timed?.[date] ?? 0;
  return trips >= 10 * BUSY && found < trips * TERMINAL_SHARE ? [`Only ${found} of ${trips} trips into Port Authority were timed there on ${date}.`] : [];
}

/** Space or a daily allowance that is nearly used up, and work already dropped because of one. Every line here is something
 *  Jeff must hear about the same day, with the fix, instead of a note in a code comment. */
export function limitProblems({ collection: c, arrivalConfidence: a, transitTrouble: t, trainLateness, estimateScore, gates, status, pabtGates, latest, fleet, limits }: LimitHealth, now: number): string[] {
  const problems: string[] = [], archive = c?.archive;
  const room: [string, number | undefined, number | undefined][] = [
    ['Bus answers waiting to be archived', c?.bytes, c?.byteLimit],
    ['The server database', c?.databaseBytes, c?.databaseByteLimit],
    // Optional saving is turned away from about 90%, to keep room for the rest of the day, so zero left would be too late.
    ['Database writes today', c?.reservedWrites, c?.dailyWriteReservationLimit],
    ['The private archive', archive?.reservedBytes, archive?.rawByteLimit],
    ['Archive writes over 32 days', archive?.classAReserved32Days, archive?.rawClassALimit32Days],
    ['Archive reads over 32 days', archive?.classBReserved32Days, archive?.rawClassBLimit32Days],
    ['Arrival history', a?.bytes, a?.byteLimit],
    // A server from before this field leaves the whole part out.
    ...(t?.scratch ? [['Stats\' working space', t.scratch.peakBytes, t.scratch.byteLimit] as [string, number | undefined, number | undefined]] : []),
  ];
  const budget = t?.budget;
  if (budget?.limits) {
    for (const counter of Object.keys(BUDGET_NAMES) as BudgetCounter[])
      room.push([BUDGET_NAMES[counter], budget[counter], budget.limits[counter]]);
  }
  for (const [name, used, limit] of room) {
    // A renamed field must not turn this check off without a word.
    if (used === undefined || !limit) problems.push(`${name}: the server did not say how much is used.`);
    else if (used >= limit * LIMIT_WARNING) problems.push(`${name}: ${Math.floor(used / limit * 100)}% of the limit is used.`);
  }
  const jobs: [string, string | undefined][] = [['Saving bus answers', c?.reason], ['The raw archive', c?.rawArchive?.reason],
    ['The archive of tidy copies', archive?.reason], ['Arrival history', a?.reason], ['Stats', t?.reason]];
  for (const [name, reason] of jobs) {
    if (!reason) problems.push(`${name}: the server did not say how it is doing.`);
    else if (/limit|budget|quota/.test(reason)) problems.push(`${name} stopped at a limit: ${STOPPED[reason] ?? reason}.`);
  }
  const lost = c?.rawArchive?.missing;
  if (lost === undefined) problems.push('The server did not say how many raw answers were lost.');
  else if (lost > LOST_BEFORE_BACKUPS) problems.push(`${lost - LOST_BEFORE_BACKUPS} raw answers were lost for good since the backups went live.`);
  // Older servers do not send the time.
  const savedAt = c?.rawArchive?.lastSavedAt;
  if (savedAt !== undefined && !(savedAt !== null && now - savedAt < RAW_QUIET_MS)) problems.push('The raw archive saved nothing in the last 10 minutes.');
  // Dec 30, 2026: with every feed in packs the list was empty for 17 minutes an hour, and the page in Settings could not be read.
  if (!c?.rawArchive?.hoursUTC?.length) problems.push('The list of saved hours is empty, so Settings cannot show what Dale records.');
  if (c?.rawArchive?.stuck) problems.push(`${c.rawArchive.stuck} raw answers are stuck and not archived.`);
  if (a?.refusedRowLimit) problems.push(`${a.refusedRowLimit} arrival history updates were refused for space.`);
  if (a?.days?.refusedRowLimit) problems.push(`${a.days.refusedRowLimit} arrivals did not fit in the history by day.`);
  if (a?.days?.unreadableRows) problems.push(`The history by day met an unreadable row ${a.days.unreadableRows} times.`);
  if (a?.days?.noteFailures) problems.push(`Noting the schedule in the history by day failed ${a.days.noteFailures} times.`);
  if (a?.days?.incompleteDates) problems.push(`Dates in the history by day missing part of their schedule: ${a.days.incompleteDates}.`);
  if (a?.unknownDates) problems.push(`Dates left out because the weather that day is not known: ${a.unknownDates}. Look them up and add them to CHECKED_WEATHER in src/domain/comparableDays.ts.`);
  if (a?.possibleGaps === undefined) problems.push('The server did not say how many possible gaps arrival history has.');
  else if (a.possibleGaps > KNOWN_ARRIVAL_GAPS) problems.push(`Arrival history has ${a.possibleGaps} possible gaps, up from the one known gap.`);
  if (a?.failures === undefined) problems.push('The server did not say how many arrival history failures there were.');
  else if (a.failures > 0) problems.push(`Arrival history failed ${a.failures} times.`);
  if (a?.reason === 'error') problems.push('Arrival history stopped with an error.');
  const flags = c?.dataChecks?.flags;
  if (!Array.isArray(flags)) problems.push('The server did not say whether the feeds answered and could be read.');
  else for (const flag of flags) {
    const match = typeof flag === 'string' && /^(feed-no-answer|feed-unreadable):(.+)$/.exec(flag);
    if (!match) continue;
    const feed = Object.hasOwn(FEED_RULES, match[2]!) ? match[2] : 'An unrecognized feed';
    problems.push(match[1] === 'feed-no-answer' ? `${feed} did not answer.` : `${feed} gave an unreadable answer.`);
  }
  if (!Array.isArray(gates?.routes) || typeof gates.enabled !== 'boolean') problems.push('The server did not say which routes have live gates ready.');
  else {
    const paused = gates.routes.filter(route => route?.state === 'quota-paused').length;
    if (paused) problems.push(`Live gates stopped at the request allowance for ${paused} route(s).`);
    if (gates.enabled && !gates.routes.some(route => route?.state === 'ready')) problems.push('Live gates are on, but no route is ready.');
  }
  const trimmed = status?.updateDiagnostics?.trimmedUpdates;
  if (trimmed !== undefined && trimmed > 0) problems.push(`Dale left ${trimmed} trip updates out of its latest live answer because it was too large.`);
  if (pabtGates && typeof pabtGates.truncated !== 'boolean') problems.push('The server did not say whether it left out any Port Authority gate rows.');
  else if (pabtGates?.truncated) problems.push('Dale left rows out of the Port Authority gate board because it was too large.');
  // The answer's own total is not a problem: the Saved data page shows the newest readings on purpose and says so. What the
  // size limit cut is counted on each source.
  const cutForSize = (latest?.sources ?? []).reduce((sum, source) => sum + (source.omitted ?? 0), 0);
  if (cutForSize > 0) problems.push(`Dale left ${cutForSize} readings out of its latest data answer because it was too large.`);
  if (fleet?.omitted && fleet.omitted > 0) problems.push(`Dale left ${fleet.omitted} bus or train positions out of the live map answer at a row limit.`);
  // Counted when Stats reads a finished day, because a save without its predictions still reports itself as a good save.
  const day = t?.coverage;
  if (day?.status === undefined) problems.push('The server did not say how complete the last finished Stats day was.');
  else if (day.status !== 'complete') problems.push(`Stats ${day.status === 'missing' ? 'has no' : 'has incomplete'} coverage for its last finished day.`);
  if (day?.archiveGaps === undefined) problems.push('The server did not say how many archive gaps the last finished Stats day had.');
  else if (day.archiveGaps > 0) problems.push(`Stats hit ${day.archiveGaps} archive gaps on its last finished day.`);
  if (day?.predictionOmissions === undefined) problems.push('The server did not say how many tidy copies are missing NJ Transit\'s predictions.');
  else if (day.predictionOmissions) problems.push(`NJ Transit's predictions did not fit in ${day.predictionOmissions} of ${day.polls} tidy copies on the last day Stats finished. The original answers have them.`);
  if (limits) addRecentLimits(problems, limits, now);
  problems.push(...oldGhostDays(t, now).problems);
  const trains = missingTrainDays(trainLateness, now);
  if (trains) problems.push(trains);
  problems.push(...estimateScoreProblems(estimateScore, now));
  // An old day takes about a day of the leftover allowance, and the newest day goes first.
  if (t?.ghostOldDate && t.ghostOldSince && now - t.ghostOldSince > 3 * 24 * HOUR)
    problems.push(`The ghost-bus recount for ${t.ghostOldDate} is still unfinished after 3 days, and older days wait behind it.`);
  // From Dec 8 to 20, 2026 one unfinished day stopped every later count, and nothing said so.
  // A second try is of an old day, so it counts from its own start; it needs hours, not a day.
  const pending = t?.ghostPendingDate, retriedAt = t?.ghostDaysSkipped?.find(({ date }) => date === pending)?.retriedAt;
  if (pending && (retriedAt ? now - retriedAt > 24 * HOUR : now - Date.parse(`${pending}T00:00:00Z`) > 4 * 24 * HOUR))
    problems.push(`The ghost-bus count for ${pending} is still unfinished, and later days wait behind it.`);
  return problems;
}

/** Gaps on NJ Transit's side, which nothing in Dale can fill: listed, so a red check always means Dale has something to fix. */
export const agencyGaps = ({ limits }: LimitHealth, now: number): string[] => {
  const at = limits?.lastBoardUnansweredAt;
  return typeof at === 'number' && at > now - 24 * HOUR && at <= now
    ? ['NJ Transit gave no departure board for a terminal for over 16 minutes in the last 24 hours, though Dale kept asking, so that day’s missing-bus count may be partial.'] : [];
};

/** Old days Dale is still working through from the saved originals. Nothing is lost and nothing is new, so these are told
 *  apart from problems. `limitProblems` still reports a day given up, a day added since yesterday, and a queue that stopped. */
export const catchingUp = (health: LimitHealth, now: number): string[] => oldGhostDays(health.transitTrouble, now).catchingUp;

/** On Dec 27, 2026 Stats had counted 2 of the 31 saved days of train answers, and nothing said so. The first service day
 *  with a saved train answer is Nov 25, 2026, and every one since is counted (Jan 1, 2027). */
const FIRST_TRAIN_DAY = Date.parse('2026-11-25T00:00:00Z');
function missingTrainDays(trains: LimitHealth['trainLateness'], now: number): string | undefined {
  if (trains?.countedDays === undefined) return 'The server did not say how many days of trains are counted.';
  // Yesterday is counted during today, so only the days up to the one before it are expected.
  // When yesterday is counted already, it must not stand in for an older day that is missing.
  const today = localYmd(now, 'America/New_York').replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3');
  const saved = (Date.parse(`${today}T00:00:00Z`) - FIRST_TRAIN_DAY) / (24 * HOUR) - 1;
  const newest = trains.newestCountedDay ? Date.parse(trains.newestCountedDay + 'T00:00:00Z') : NaN;
  const counted = trains.countedDays - (newest >= FIRST_TRAIN_DAY + saved * 24 * HOUR ? 1 : 0);
  return counted < saved ? `Stats has counted ${counted} of ${saved} saved days of trains.` : undefined;
}

/** Why a day is not scored, when Dale's own saves are at fault. NJ Transit putting two buses on many trips is not. */
const LEFT_OUT: Record<string, string> = {
  gap: 'Dale saved nothing for over 10 minutes while buses ran', 'no-estimates': 'over 5% of its saves lack the estimates',
};
/** The first days are scored on Jan 1, 2027, so by now one has to be. */
const FIRST_SCORES_BY = Date.parse('2027-01-04T00:00:00Z');
/** The nightly score of NJ Transit's estimates. A server from before it has nothing to say. */
function estimateScoreProblems(score: LimitHealth['estimateScore'], now: number): string[] {
  if (!score) return [];
  const { leftOut = [], newestCountedDay } = score, done = [...leftOut.map(({ day }) => day), ...newestCountedDay ? [newestCountedDay] : []].sort();
  const newest = done.at(-1), age = (day: string) => now - Date.parse(`${day}T00:00:00Z`);
  // A day's buses run until the next morning and it is scored later that morning, so by then the day before it is under three days old.
  return [...!newest && now > FIRST_SCORES_BY ? ['The nightly score of NJ Transit\'s estimates has not finished a single day.'] : [],
    ...newest && age(newest) > 3 * 24 * HOUR ? [`The nightly score of NJ Transit's estimates stopped after ${newest}.`] : [],
    ...leftOut.filter(({ day, reason }) => LEFT_OUT[reason] && age(day) < 3 * 24 * HOUR).map(({ day, reason }) =>
      `${day} is not in the score of NJ Transit's estimates: ${LEFT_OUT[reason]}.`)];
}

function oldGhostDays(t: LimitHealth['transitTrouble'], now: number): { problems: string[]; catchingUp: string[] } {
  // A server from before these fields leaves them out. A week is long enough to hear about a day that cannot be counted again.
  const pending = t?.ghostPendingDate, skipped = t?.ghostDaysSkipped ?? [], dropped = t?.ghostRecountsDropped ?? [];
  const recent = (at: number | undefined, days = 1) => !!at && now - at < days * 24 * HOUR;
  // An old day can be given up weeks later, so the week runs from then; a server without that time goes by the day itself.
  const thisWeek = (date: string, at?: number) => recent(at || Date.parse(`${date}T00:00:00Z`), 8);
  const problems: string[] = [], waiting: string[] = [];
  // The newest day goes first, and one old day at a time comes after it.
  const moving = !!t?.ghostOldDate || !!pending || [...skipped, ...dropped].some((day) => recent(day.at) || recent('retriedAt' in day ? day.retriedAt : undefined));
  let stopped = false;
  const wait = (text: string, at?: number, againAt?: number) => {
    if (recent(at)) problems.push(text);
    else waiting.push(text);
    // A day with a set time for its next try is not late until a day after that time.
    if (!moving && !(againAt && now - againAt < 24 * HOUR)) stopped = true;
  };
  for (const { date, reason, retriedAt, againAt, at } of skipped) {
    if (!Object.hasOwn(GHOST_GIVEN_UP, reason) || date === pending || date === t?.ghostOldDate) continue;
    const tried = retriedAt || !(GHOST_TRIED_AGAIN.has(reason) || (reason === 'schedule-context-unavailable' && at && at < SCHEDULES_COMPARED_SINCE));
    // Only a server that also names the unfinished day has the second try.
    if (pending !== undefined && (againAt || !tried))
      wait(`The ghost-bus count for ${date} is still missing: ${GHOST_GIVEN_UP[reason]}. Dale tries it again from the saved originals.`, at, againAt);
    else if (thisWeek(date, at)) problems.push(`The ghost-bus count for ${date} was given up: ${GHOST_GIVEN_UP[reason]}.`);
  }
  for (const { date, reason, at, againAt } of dropped) {
    if (date === t?.ghostOldDate) continue;
    const text = `The better ghost-bus recount for ${date} was given up: ${GHOST_GIVEN_UP[reason] ?? 'the server did not say why'}. Its first count stays`;
    if (againAt) wait(`${text}, and Dale tries the recount again.`, at, againAt);
    else if (thisWeek(date, at)) problems.push(`${text}.`);
  }
  if (stopped) problems.push('Old ghost-bus days are still missing, and Dale has not started on one in the last 24 hours.');
  return { problems, catchingUp: waiting };
}

const LIMIT_JOBS: Record<string, string> = {
  'bus-history': 'Saving bus answers', 'raw-archive': 'The raw archive', 'tidy-archive': 'The archive of tidy copies',
  'arrival-history': 'Arrival history', 'earlier-buses': 'Earlier buses', stats: 'Saving Stats totals', 'transit-trouble': 'Stats',
  'train-lateness': 'The nightly train count', 'estimate-score': 'The nightly score of NJ Transit\'s estimates', 'pabt-gates': 'Saving gate matching rows', 'latest-readings': 'Saving the latest readings', 'crossing-history': 'Saving bridge and tunnel times by the half hour',
};
const EARLIER_REFUSALS: Record<string, string> = { 'future-batch': 'a saved answer was dated in the future', error: 'the saved data could not be processed' };
function addRecentLimits(problems: string[], limits: NonNullable<LimitHealth['limits']>, now: number) {
  const recent = (at: number | null | undefined) => typeof at === 'number' && at > now - 24 * HOUR && at <= now;
  if (recent(limits.lastBoardIndexFailureAt)) problems.push('Dale read a terminal’s departure board late, or could not use one, in the last 24 hours, so that day’s missing-bus count may be partial.');
  const dropped = limits.droppedBatches;
  if (dropped && dropped.count > 0 && recent(dropped.lastAt))
    problems.push(`Dale has left bus records out of ${dropped.count} saved polls because a batch was too large, most recently in the last 24 hours.`);
  const earlier = limits.earlierBuses?.lastRefusal;
  if (earlier && recent(earlier.at)) {
    const code = earlier.reason;
    const reason = Object.hasOwn(EARLIER_REFUSALS, code) ? EARLIER_REFUSALS[code]
      : Object.hasOwn(STOPPED, code) ? STOPPED[code] : 'the server did not say why';
    const saved = limits.earlierBuses?.lastSuccessAt;
    const recovery = saved === earlier.at ? ' The checkpoint still advanced.'
      : typeof saved === 'number' && saved > earlier.at ? ' It saved data again afterward.' : '';
    problems.push(`Earlier buses could not save all its data in the last 24 hours because ${reason}.${recovery}`);
  }
  if (limits.roadTimes?.unavailable) problems.push('Dale could not read whether road times hit a limit.');
  const road = limits.roadTimes?.lastRefusal;
  if (road && recent(road.at) && (road.reason === 'hourly-cap' || road.reason === 'daily-cap'))
    problems.push(`Road times stopped at Dale’s ${road.reason === 'hourly-cap' ? 'hourly' : 'daily'} request allowance in the last 24 hours.`);
  const { earth } = limits;
  if (earth?.unavailable) problems.push('Dale could not read how many of Google’s free 3D openings are used.');
  if (earth?.month !== undefined && earth.month >= 0.8 * ROOTS_PER_MONTH) problems.push(`${earth.month} of Google’s ${ROOTS_PER_MONTH.toLocaleString('en-US')} free 3D openings were used in 31 days; at the limit the map shows free photos instead.`);
  if (earth?.day !== undefined && earth.day >= 0.8 * ROOTS_PER_DAY) problems.push(`${earth.day} of Dale’s ${ROOTS_PER_DAY} Google 3D openings a day were used in the last 24 hours.`);
  const { roadAhead } = limits;
  if (roadAhead?.unavailable) problems.push('Dale could not read how many looks at the live traffic are used today.');
  if (roadAhead?.day !== undefined && roadAhead.day >= 0.8 * LOOKS_PER_DAY) problems.push(`${roadAhead.day} of Dale’s ${LOOKS_PER_DAY} looks a day at the live traffic were used today (the count starts again at midnight UTC); at the limit the Car page’s traffic picture stops until then.`);
  const event = limits.lastLimit;
  if (event && recent(event.at) && !(event.job === 'earlier-buses' && event.at === earlier?.at)) {
    const job = Object.hasOwn(LIMIT_JOBS, event.job) ? LIMIT_JOBS[event.job] : 'A saving job';
    const reason = Object.hasOwn(STOPPED, event.reason) ? STOPPED[event.reason] : 'the server did not say which limit';
    // The job may have carried on with less, such as a day counted without a neighbor's schedule, so this never says it stopped.
    problems.push(`${job} hit a limit in the last 24 hours because ${reason}.`);
  }
}
