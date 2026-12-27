import type { DepartureEvidence } from './liveDepartures';
import { addDays, parseYmd, tzOffsetMinutes, validServiceDate, zonedWallTime } from './time';

export const PABT_TIME_ZONE = 'America/New_York';
const MAX_ROWS = 3000;
// The public board limits each field to 80 characters before saving it.
const MAX_FIELD_LENGTH = 80;
const MINUTE_MS = 60_000;
/** A board older than this is marked old on the gates page and is not used on a trip page. */
export const BOARD_STALE_MS = 180_000;

export type PabtStatus = { kind: 'boarding' } | { kind: 'in'; minutes: number }
  | { kind: 'at'; at: number } | { kind: 'other'; text: string };

export interface PabtBoardRow {
  route: string;
  destination: string;
  /** The bus's sign exactly as the board prints it; the schedule names a trip with the same text. */
  sign: string;
  scheduledAt: number;
  gate: string | null;
  status: PabtStatus;
}

export interface PabtBoardData {
  ageSeconds: number;
  rows: PabtBoardRow[];
  truncated: boolean;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const field = (value: unknown): value is string => typeof value === 'string' && value.length <= MAX_FIELD_LENGTH;

function clockMinutes(text: string): number | undefined {
  const match = /^(0?[1-9]|1[0-2]):([0-5]\d)\s+(AM|PM)$/i.exec(text);
  if (!match) return undefined;
  return (Number(match[1]) % 12 + (match[3]!.toUpperCase() === 'PM' ? 12 : 0)) * 60 + Number(match[2]);
}

function easternMinute(date: string, minutes: number): number | undefined {
  const [year, month, day] = parseYmd(date);
  const hour = Math.floor(minutes / 60), minute = minutes % 60;
  const at = zonedWallTime(year, month, day, hour, minute, PABT_TIME_ZONE);
  // A skipped time has no matching wall clock. A repeated time uses the first occurrence.
  return at + tzOffsetMinutes(at, PABT_TIME_ZONE) * MINUTE_MS === Date.UTC(year, month - 1, day, hour, minute) ? at : undefined;
}

function statusFor(raw: string, date: string, scheduledMinutes: number, scheduledMinuteAt: number): PabtStatus {
  const text = raw.trim();
  if (/^all aboard$/i.test(text)) return { kind: 'boarding' };
  const countdown = /^in (\d+) mins?$/i.exec(text);
  const minutes = Number(countdown?.[1]);
  if (Number.isSafeInteger(minutes)) return { kind: 'in', minutes };
  const clock = clockMinutes(text);
  if (clock !== undefined) {
    // The status clock has no date. Place it on the nearest wall-clock day around the scheduled time.
    const delta = clock - scheduledMinutes;
    const day = delta < -720 ? addDays(date, 1) : delta > 720 ? addDays(date, -1) : date;
    const at = easternMinute(day, clock);
    if (at !== undefined && at >= scheduledMinuteAt) return { kind: 'at', at };
  }
  return { kind: 'other', text };
}

function parseRow(value: unknown): PabtBoardRow | undefined {
  const row = record(value);
  if (!row || !field(row.route) || !field(row.header) || !field(row.sched) || !field(row.gate) || !field(row.status)) return undefined;
  const route = row.route.trim();
  if (!route) return undefined;
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}:[0-5]\d)(?::([0-5]\d))?\s+(AM|PM)$/i.exec(row.sched.trim());
  if (!match) return undefined;
  const date = match[3]! + match[1]!.padStart(2, '0') + match[2]!.padStart(2, '0');
  const minutes = clockMinutes(`${match[4]} ${match[6]}`);
  if (!validServiceDate(date) || minutes === undefined) return undefined;
  const scheduledMinuteAt = easternMinute(date, minutes);
  if (scheduledMinuteAt === undefined) return undefined;
  const header = row.header.trim(), firstWord = header.split(/\s/, 1)[0];
  const destination = firstWord?.toUpperCase() === route.toUpperCase() ? header.slice(route.length).trimStart() : header;
  const gate = row.gate.trim();
  return {
    route, destination, sign: header,
    scheduledAt: scheduledMinuteAt + Number(match[5] ?? 0) * 1000,
    gate: gate && gate.toUpperCase() !== 'EMPTY' ? gate : null,
    status: statusFor(row.status, date, minutes, scheduledMinuteAt),
  };
}

/** Decode the public board without retaining fields outside the rider-facing contract. */
export function parsePabtBoard(value: unknown): PabtBoardData | null {
  const board = record(value);
  if (!board || board.v !== 1 || board.stop !== 'PABT' || typeof board.source !== 'string' || !board.source.trim()
    || !Array.isArray(board.rows) || typeof board.ageSeconds !== 'number'
    || !Number.isSafeInteger(board.ageSeconds) || board.ageSeconds < 0) return null;
  const rows: PabtBoardRow[] = [];
  for (const value of board.rows.slice(0, MAX_ROWS)) {
    const row = parseRow(value);
    if (row) rows.push(row);
  }
  if (!rows.length) return null;
  rows.sort((a, b) => a.scheduledAt - b.scheduledAt);
  return { ageSeconds: board.ageSeconds, rows, truncated: board.truncated === true || board.rows.length > MAX_ROWS };
}

/** Pins a held board's correction to the first one a live answer confirmed after it arrived (`firstConfirmed`, from the
 * app clock), so a later correction (a phone clock set mid-visit) never moves its saved time; a board that already has
 * one, or none confirmed yet, is returned unchanged (CodeRabbit and Neon reviews of #463). */
export function pinBoardOffset<T extends { receivedOffset: number | undefined }>(board: T, firstConfirmed: number | undefined): T {
  return board.receivedOffset === undefined && firstConfirmed !== undefined ? { ...board, receivedOffset: firstConfirmed } : board;
}

/** When the board was saved, on the app's corrected clock: the phone time it arrived, moved by the phone-clock
 * correction, minus the age the Worker reported. `now` on screen is corrected too, so both sides use one clock.
 * `receivedOffset` is the correction a live answer had confirmed when the board arrived; with none confirmed yet it is
 * undefined and the current correction is used until pinBoardOffset pins the first one learned after it (Neon review
 * of #463). */
export function boardSavedAt(receivedWall: number, ageSeconds: number, receivedOffset: number | undefined, currentOffset: number): number {
  return receivedWall + (receivedOffset ?? currentOffset) - ageSeconds * 1000;
}

export function countdownTime(minutes: number, savedAt: number): number | undefined {
  const at = savedAt + minutes * MINUTE_MS;
  return Math.abs(at) <= 8.64e15 ? at : undefined;
}

/** Relative statuses describe the board when it was saved. An explicit clock still keeps a late bus visible.
 * A bus scheduled within the last 5 minutes or later always stays. "Boarding" and "in N" rows stay while the board
 * is under 10 minutes old (NJ Transit's countdowns round and lag), then only until their implied time is 5 minutes past. */
export function stillUpcoming(row: PabtBoardRow, now: number, savedAt: number): boolean {
  const cutoff = now - 5 * MINUTE_MS, status = row.status;
  if (row.scheduledAt >= cutoff) return true;
  if (status.kind === 'boarding' || status.kind === 'in') {
    const at = status.kind === 'boarding' ? savedAt : countdownTime(status.minutes, savedAt);
    return now - savedAt <= 10 * MINUTE_MS || (at !== undefined && at >= cutoff);
  }
  return row.scheduledAt >= cutoff || (status.kind === 'at' && status.at >= cutoff);
}

const signKey = (text: string) => text.toUpperCase().replace(/[^A-Z0-9]/g, '');

/** The board's own row for one scheduled bus: the same minute and the same sign, word for word. Two such rows, or none,
 * is no answer, so a rider never sees another bus's gate or countdown. */
export function boardRowFor(rows: PabtBoardRow[], sign: string, departs: number): PabtBoardRow | undefined {
  const key = signKey(sign), minute = Math.floor(departs / MINUTE_MS);
  const found = rows.filter(row => Math.floor(row.scheduledAt / MINUTE_MS) === minute && signKey(row.sign) === key);
  return key && found.length === 1 ? found[0] : undefined;
}

/** When the board says the bus leaves: its countdown, "All Aboard", or a clock time later than the timetable's. A clock
 * time that only repeats the timetable says nothing new (the board shows one until about 30 minutes before). */
export function boardLeaves(row: PabtBoardRow, savedAt: number): { at: number; boarding: boolean } | undefined {
  const { status } = row;
  if (status.kind === 'boarding') return { at: savedAt, boarding: true };
  const at = status.kind === 'in' ? countdownTime(status.minutes, savedAt) : status.kind === 'at' && status.at - row.scheduledAt >= 2 * MINUTE_MS ? status.at : undefined;
  return at === undefined ? undefined : { at, boarding: false };
}

export interface SavedBoard { rows: PabtBoardRow[]; savedAt: number }
const BOARD_SPEAKS = new Set<DepartureEvidence['kind']>(['live', 'checking', 'unavailable', 'stale', 'ambiguous', 'date-unknown', 'no-prediction', 'limited']);

/** A bus list's evidence with the terminal board's own departure time (D96), so a late or still boarding bus counts to
 * the time the board gives and stays listed. The bus's own GPS and estimate win; a cancelled, skipped or gone bus is
 * left alone. Board minutes are whole, so a time within two minutes of the timetable is the timetable's. */
export function withBoard(evidence: DepartureEvidence, board: SavedBoard | undefined, bus: { sign: string; departs: number; stopIndex: number }, now: number): DepartureEvidence {
  if (!board || !BOARD_SPEAKS.has(evidence.kind) || (evidence.boarding && evidence.gpsObservedAt !== undefined)) return evidence;
  if (Math.abs(now - board.savedAt) > BOARD_STALE_MS) return evidence;
  const row = boardRowFor(board.rows, bus.sign, bus.departs), leaves = row && boardLeaves(row, board.savedAt);
  if (!leaves) return evidence;
  const settled = leaves.boarding || Math.abs(leaves.at - bus.departs) < 2 * MINUTE_MS ? bus.departs : leaves.at;
  return { ...evidence, kind: 'live', boarding: { stopIndex: bus.stopIndex, at: Math.max(now, settled), observedAt: board.savedAt, kind: 'departure' } };
}
