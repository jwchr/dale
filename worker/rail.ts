import { BodyTooLarge, readCapped } from './bounded-body';
// Live train departures from NJ Transit RailData (#80). Fixed official host, five fixed stations, one shared token.
// Field names and types follow the production schema (raildata.njtransit.com/swagger/RailData/swagger.json):
// the scalar fields Dale reads are nullable strings; ITEMS, STATIONMSGS, CAPACITY and STOPS are nullable arrays. The date layout and the New York time zone are not stated there; they follow
// the open-source jtarrio/raildata client (Apache-2.0) and are checked by parsing, never assumed: a row whose time
// does not parse is dropped and counted. See docs/RAIL_LIVE.md.
import { isPercentFull, MAX_CARS, type TrainCount } from '../src/domain/crowding';
import { tzOffsetMinutes } from '../src/domain/time';
import type { Credentials } from './njt-client';
import { looksLikeJson } from './pool';

export const RAIL_HOST = 'https://raildata.njtransit.com';
export const RAIL_SOURCE = 'NJ Transit RailData';
/** The household stations, Secaucus (two levels, never merged) and New York Penn, with the line filter each uses. */
export const RAIL_STATIONS: Readonly<Record<string, string>> = { AS: 'PV', EX: 'PV', TS: 'PV', SE: '', NY: '' };
/** One agency request per station per minute at most: five stations stay under 7,200 a day, below the 40,000 limit. */
export const RAIL_BOARD_MS = 60_000;
const RAIL_LAST_GOOD_MS = 10 * 60_000;
/** After NJ Transit says the limit is reached, every station waits this long before asking again. */
export const RAIL_PAUSE_MS = 15 * 60_000;
/** NJ Transit allows 10 token requests a day and recommends one. Dale uses at most 3, an hour apart, so the manual
 * rail check keeps room for its own (docs/RAIL_API_CHECK.md). */
export const RAIL_MINTS_PER_DAY = 3;
const MINT_GAP_MS = 3600_000, DAY_MS = 24 * 3600_000, TOKEN_REFRESH_MS = 23 * 3600_000;
const MAX_ROWS = 40, MAX_BYTES = 524_288, TIMEOUT_MS = 12_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const TIME_ZONE = 'America/New_York';

export interface RailDeparture {
  trainId: string; line: string | null; lineCode: string | null; destination: string | null;
  /** NJ Transit's scheduled departure from this station (epoch ms). */
  scheduledAt: number;
  /** Only when NJ Transit names one; never guessed. */
  track: string | null;
  /** NJ Transit's own status words (for example "BOARDING"), unchanged apart from spacing. */
  status: string | null;
  /** NJ Transit's delay in seconds; negative is early. Null when NJ Transit gives none. */
  secondsLate: number | null;
  /** When NJ Transit last changed this row (epoch ms), or null. */
  updatedAt: number | null;
  /** NJ Transit's own passenger count for this train, when it sends one. */
  load?: TrainCount;
}
/** Secaucus lower-level tracks as signed for riders: NJ Transit RailData V2.1 Appendix II (as quoted in review) and the
 * jtarrio/raildata client's SpecialTracks table agree. Applied to TS only, never to SE. */
const TS_SIGNED_TRACKS: Readonly<Record<string, string>> = { '1': 'G', '2': 'F', '3': 'H', '4': 'E' };
export type RailFailure = 'service-message' | 'configuration-missing' | 'token-limit' | 'access-denied' | 'rate-limited' | 'http-error'
  | 'timed-out' | 'network-error' | 'response-too-large' | 'unexpected-response' | 'unexpected-schema' | 'api-error';
export interface RailBoard {
  v: 1; source: typeof RAIL_SOURCE; station: string;
  state: 'ok' | 'unavailable'; reason?: RailFailure;
  /** Why the latest refresh failed while this board was retained. */
  lastError?: RailFailure;
  /** When Dale received this answer from NJ Transit; null when there is none. Receipt is not NJ Transit's own time. */
  receivedAt: number | null;
  departures: RailDeparture[];
  /** Rows dropped because a required field was missing or did not parse. */
  skippedRows: number;
}

export class RailError extends Error { constructor(readonly code: RailFailure, readonly emptyBody = false) { super(code); } }
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** "18-Nov-2026 09:15:00 PM" in New York time, to epoch ms; undefined when it is not exactly that shape and a real date. */
export function parseRailTime(value: unknown): number | undefined {
  if (typeof value !== 'string') return;
  const m = /^(\d{2})-([A-Za-z]{3})-(\d{4}) (\d{2}):(\d{2}):(\d{2}) ([AP]M)$/.exec(value.trim());
  if (!m) return;
  const day = Number(m[1]), month = MONTHS.indexOf(m[2]![0]!.toUpperCase() + m[2]!.slice(1).toLowerCase()) + 1, year = Number(m[3]);
  const hour12 = Number(m[4]), minute = Number(m[5]), second = Number(m[6]);
  if (month < 1 || hour12 < 1 || hour12 > 12 || minute > 59 || second > 59 || year < 2000 || year > 2100) return;
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCDate() !== day || check.getUTCMonth() !== month - 1) return;
  const hour = (hour12 % 12) + (m[7] === 'PM' ? 12 : 0);
  // Only a wall time that names exactly one instant: a time skipped in spring or repeated in fall is not guessed.
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  const fits = [wall + 4 * 3600_000, wall + 5 * 3600_000].filter((t) => t + tzOffsetMinutes(t, TIME_ZONE) * 60_000 === wall);
  return fits.length === 1 ? fits[0] : undefined;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
/** Plain, bounded display text: entities decoded, tags and control characters removed, spacing collapsed. */
export function railText(value: unknown, max = 64): string | null {
  // Bounded before any pattern runs, so a hostile field cannot make cleanup slow.
  if (typeof value !== 'string' || value.length > max * 8) return null;
  const text = value
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#(\d+);?|&#x([0-9a-f]+);?|&([a-z]{2,6});/gi, (all, dec, hex, name) => {
      const code = dec ? Number(dec) : hex ? parseInt(hex, 16) : undefined;
      if (code !== undefined) return code > 31 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) && code !== 127 ? String.fromCodePoint(code) : ' ';
      return ENTITIES[String(name).toLowerCase()] ?? all;
    })
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ').trim();
  return text && text.length <= max ? text : null;
}

const signedTrack = (station: string, track: string | null) => track && station === 'TS' ? (Object.hasOwn(TS_SIGNED_TRACKS, track) ? TS_SIGNED_TRACKS[track]! : track) : track;

const digits = (value: unknown) => typeof value === 'string' && /^\d{1,5}$/.test(value.trim()) ? Number(value.trim()) : undefined;
/**
 * The passenger count in one board row (CAPACITY). In 796 of 3,319 counts saved on Dec 22, 2026 the count named another
 * train than the row did, so only a count that names this train is used. Cars are kept only when NJ Transit numbers
 * them 1, 2, 3 from front to back with none missing and they add up to the train's own total.
 * Vehicle numbers, car numbers, head counts and coordinates are dropped.
 */
function trainCount(capacity: unknown, trainId: string, receivedAt: number): TrainCount | undefined {
  if (!Array.isArray(capacity) || capacity.length !== 1) return;
  const count: unknown = capacity[0];
  if (!object(count) || typeof count.VEHICLE_NO !== 'string' || count.VEHICLE_NO.trim() !== trainId) return;
  const percent = digits(count.CUR_PERCENTAGE), at = parseRailTime(count.CREATED_TIME);
  if (!isPercentFull(percent) || at === undefined || at > receivedAt) return;
  const sections: unknown[] = Array.isArray(count.SECTIONS) ? count.SECTIONS : [];
  const rows = ['Front', 'Middle', 'Back'].flatMap((place) => sections.flatMap((s) => object(s) && s.SECTION_POSITION === place && Array.isArray(s.CARS) ? s.CARS as unknown[] : []));
  const cars = rows.flatMap((car, i) => {
    const full = object(car) && digits(car.CAR_POSITION) === i + 1 ? digits(car.CUR_PERCENTAGE) : undefined;
    return isPercentFull(full) ? [full] : [];
  });
  const riders = rows.reduce<number>((sum, car) => sum + (digits(object(car) ? car.CUR_PASSENGER_COUNT : undefined) ?? NaN), 0);
  const whole = rows.length > 1 && rows.length <= MAX_CARS && cars.length === rows.length && riders === digits(count.CUR_PASSENGER_COUNT);
  return { percent, at, ...(whole && { cars }) };
}

/** One getTrainSchedule19Rec answer, reduced to what the Train screen shows. GPS, colors and messages are dropped. */
export function normalizeRailBoard(value: unknown, station: string, receivedAt: number): RailBoard {
  // The response's station name is a short form ("New York" for New York Penn Station), so only the code must match.
  if (!object(value) || value.STATION_2CHAR !== station || !('ITEMS' in value)) throw new RailError('unexpected-schema');
  const items = value.ITEMS === null ? [] : value.ITEMS;
  if (!Array.isArray(items)) throw new RailError('unexpected-schema');
  // A fullscreen station message replaces the board and leaves ITEMS empty: that is not "no trains". Its text is never shown.
  if (!items.length && Array.isArray(value.STATIONMSGS)
    && value.STATIONMSGS.some((m) => object(m) && typeof m.MSG_TYPE === 'string' && m.MSG_TYPE.trim().toLowerCase() === 'fullscreen')) throw new RailError('service-message');
  const departures: RailDeparture[] = [];
  let skippedRows = Math.max(0, items.length - MAX_ROWS);
  for (const row of items.slice(0, MAX_ROWS)) {
    const trainId = object(row) && typeof row.TRAIN_ID === 'string' ? row.TRAIN_ID.trim() : '';
    const scheduledAt = object(row) ? parseRailTime(row.SCHED_DEP_DATE) : undefined;
    if (!object(row) || !/^[A-Za-z0-9]{1,12}$/.test(trainId) || scheduledAt === undefined) { skippedRows++; continue; }
    const late = typeof row.SEC_LATE === 'string' && /^-?\d{1,6}$/.test(row.SEC_LATE.trim()) ? Number(row.SEC_LATE.trim()) : null;
    const load = trainCount(row.CAPACITY, trainId, receivedAt);
    departures.push({
      trainId, line: railText(row.LINE, 40), lineCode: railText(row.LINECODE, 4), destination: railText(row.DESTINATION),
      scheduledAt, track: signedTrack(station, railText(row.TRACK, 8)), status: railText(row.STATUS, 40), secondsLate: late,
      updatedAt: parseRailTime(row.LAST_MODIFIED) ?? null, ...(load && { load }),
    });
  }
  // Rows were sent but none could be read: that is not "no trains".
  if (items.length && !departures.length) throw new RailError('unexpected-schema');
  departures.sort((a, b) => a.scheduledAt - b.scheduledAt || a.trainId.localeCompare(b.trainId));
  return { v: 1, source: RAIL_SOURCE, station, state: 'ok', receivedAt, departures, skippedRows };
}

/** POST a multipart form to one fixed RailData method. Bodies, headers and messages never leave this function. */
async function railRequest(method: string, fields: Record<string, string>, fetchImpl: typeof fetch): Promise<unknown> {
  return (await railFetch(method, fields, fetchImpl)).value;
}

/** RailData failure codes the raw archive may record; anything else is an unreadable answer or a lost connection. */
export function railArchiveFailure(error: unknown): string {
  if (!(error instanceof RailError)) return 'network-error';
  const known = ['configuration-missing', 'token-limit', 'access-denied', 'rate-limited', 'http-error', 'response-too-large', 'timed-out', 'network-error'];
  return known.includes(error.code) ? error.code : 'invalid-response';
}

/** The exact bytes and their parsed JSON. An error body or refusal throws, so it is never archived as data. */
async function railFetch(method: string, fields: Record<string, string>, fetchImpl: typeof fetch, maxBytes = MAX_BYTES, timeoutMs = TIMEOUT_MS, raw = false): Promise<{ bytes: Uint8Array<ArrayBuffer>; value: unknown }> {
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const body = new FormData();
    for (const [key, value] of Object.entries(fields)) body.set(key, value);
    const response = await fetchImpl(`${RAIL_HOST}/api/TrainData/${method}`, {
      method: 'POST', body, headers: { accept: 'application/json' }, redirect: 'manual', cache: 'no-store', signal: ctl.signal,
    });
    // A refusal is final without its body, so a body that cannot be read still clears the token.
    if (response.status === 401 || response.status === 403) { void response.body?.cancel().catch(() => {}); throw new RailError('access-denied'); }
    // A rate limit is final without its body too, so a body that never ends cannot turn it into a timeout
    // and skip the pause (CodeRabbit, #324).
    if (response.status === 429) { void response.body?.cancel().catch(() => {}); throw new RailError('rate-limited'); }
    const statusFailure: RailFailure | undefined = response.ok ? undefined : 'http-error';
    if (!response.body) throw new RailError(statusFailure ?? 'unexpected-response', raw && !statusFailure);
    const bytes = await readCapped(response.body, maxBytes).catch(error => {
      if (error instanceof BodyTooLarge) throw new RailError('response-too-large');
      throw error;
    });
    const size = bytes.byteLength;
    let value: unknown;
    if (raw) {
      // Archive mode keeps the exact bytes and only reads small bodies, where NJ Transit's error answers fit:
      // parsing a multi-megabyte schedule would double its memory. Malformed data is kept as received.
      // The body is read before the status, so a 400 or 500 saying "Invalid token." still drops the token
      // and "Daily usage limit" still pauses (Neon, #303). An HTML or XML page, or any other answer that is not JSON, is never saved as data.
      if (size <= 16_384) try { value = JSON.parse(new TextDecoder().decode(bytes)); } catch { /* kept as received */ }
      if (!statusFailure && !looksLikeJson(bytes)) throw new RailError('unexpected-response', size === 0);
    } else try { value = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new RailError(statusFailure ?? 'unexpected-response'); }
    // NJ Transit's guide shows "Invalid token." as a body without naming an HTTP status, so the body decides.
    if (object(value) && typeof value.errorMessage === 'string') {
      throw new RailError(/invalid token/i.test(value.errorMessage) ? 'access-denied' : /daily usage limit/i.test(value.errorMessage) ? 'rate-limited' : statusFailure ?? 'api-error');
    }
    if (statusFailure) throw new RailError(statusFailure);
    return { bytes, value };
  } catch (error) {
    if (error instanceof RailError) throw error;
    throw new RailError(ctl.signal.aborted ? 'timed-out' : 'network-error');
  } finally { clearTimeout(timer); ctl.abort(); }
}

export type RailArchiveMethod = 'getVehicleData' | 'getTrainSchedule' | 'getStationMSG' | 'getStationList' | 'getStationSchedule';
export interface RailStorage { get<T>(key: string): Promise<T | undefined>; put(key: string, value: unknown): Promise<void> }
interface RailSaved { token?: { value: string; at: number }; mints: number[]; pausedUntil?: number }
const RAIL_KEY = 'rail-v1';

/** Serves one cached board per station. Token requests are counted in storage before they are sent, so a restart cannot overspend. */
export class RailBoards {
  private saved?: Promise<RailSaved>;
  private boards = new Map<string, { at: number; board: RailBoard }>();
  private lastGood = new Map<string, RailBoard>();
  private loading = new Map<string, Promise<RailBoard>>();
  private minting?: Promise<string>;
  constructor(private storage: RailStorage, private env: Credentials, private fetchImpl: typeof fetch = fetch, private clock = Date.now) {}

  async board(station: string): Promise<RailBoard> {
    if (!Object.hasOwn(RAIL_STATIONS, station)) throw new Error('unknown station');
    const cached = this.boards.get(station), now = this.clock();
    if (cached && now - cached.at < RAIL_BOARD_MS) {
      const { board } = cached;
      if (board.lastError && board.receivedAt !== null && now - board.receivedAt >= RAIL_LAST_GOOD_MS) {
        cached.board = this.unavailable(station, board.lastError);
      }
      return cached.board;
    }
    let task = this.loading.get(station);
    if (!task) {
      task = this.load(station).finally(() => this.loading.delete(station));
      this.loading.set(station, task);
    }
    return task;
  }

  /** Token requests in the last 24 hours, for the health page. Never the token. */
  async health(): Promise<{ tokenRequests24h: number; hasToken: boolean }> {
    const saved = await this.state(), now = this.clock();
    return { tokenRequests24h: saved.mints.filter((at) => now - at < DAY_MS).length, hasToken: !!saved.token };
  }

  /** One shared load, so concurrent first requests all work on the same saved object. A failed read is retried next time. */
  private state(): Promise<RailSaved> {
    this.saved ??= this.storage.get<RailSaved>(RAIL_KEY).then((stored) => ({
      mints: Array.isArray(stored?.mints) ? stored.mints.filter(Number.isFinite) : [],
      ...(stored?.token && typeof stored.token.value === 'string' && Number.isFinite(stored.token.at) ? { token: stored.token } : {}),
      ...(Number.isFinite(stored?.pausedUntil) ? { pausedUntil: stored!.pausedUntil } : {}),
    }), (error) => { this.saved = undefined; throw error; });
    return this.saved;
  }

  private async load(station: string): Promise<RailBoard> {
    let board: RailBoard;
    try {
      const saved = await this.state();
      // While paused after a rate limit, no station asks NJ Transit at all.
      if (this.clock() < (saved.pausedUntil ?? 0)) throw new RailError('rate-limited');
      board = await this.fetchBoard(station);
      this.lastGood.set(station, board);
    } catch (error) {
      const reason = error instanceof RailError ? error.code : 'unexpected-response';
      // The board from before a station message is never shown again, even after a later failed call (Neon, #486).
      if (reason === 'service-message') this.lastGood.delete(station);
      const good = this.lastGood.get(station);
      board = good && good.receivedAt !== null && this.clock() - good.receivedAt < RAIL_LAST_GOOD_MS
        ? { ...good, lastError: reason }
        : this.unavailable(station, reason);
    }
    // Failures are cached for the same minute, so a broken feed is never hammered.
    this.boards.set(station, { at: this.clock(), board });
    return board;
  }

  private unavailable(station: string, reason: RailFailure): RailBoard {
    return { v: 1, source: RAIL_SOURCE, station, state: 'unavailable', reason, receivedAt: null, departures: [], skippedRows: 0 };
  }

  /** Exactly one schedule request per call. A refused token is dropped; the next minute may mint a new one. */
  private async fetchBoard(station: string): Promise<RailBoard> {
    const saved = await this.state();
    const token = saved.token && this.clock() - saved.token.at < TOKEN_REFRESH_MS ? saved.token.value : await this.newToken(saved);
    try {
      return normalizeRailBoard(await railRequest('getTrainSchedule19Rec', { token, station, line: RAIL_STATIONS[station]! }, this.fetchImpl), station, this.clock());
    } catch (error) { await this.refused(error, token, saved); throw error; }
  }

  /** One raw RailData answer for the private archive (D84), sharing this object's token, mint limit and
   *  rate-limit pause with the Train screen. Returns the token too, so the archive can refuse any body containing it. */
  async archiveRequest(method: RailArchiveMethod, fields: Record<string, string>, maxBytes: number, timeoutMs = 30_000): Promise<{ bytes: Uint8Array<ArrayBuffer>; token: string }> {
    // The deadline is fixed before reading stored state, so a slow read cannot carry a call past it
    // (the schedule's midnight cutoff, Codex review #454).
    const deadline = this.clock() + timeoutMs;
    const saved = await this.state();
    if (this.clock() < (saved.pausedUntil ?? 0)) throw new RailError('rate-limited');
    if (deadline - this.clock() <= 0) throw new RailError('timed-out');
    // A token mint counts against the same limit, so mint and call together end by the deadline (Neon Nov26 g, #311).
    // A mint still running at the limit finishes on its own and is kept for the next call.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const token = saved.token && this.clock() - saved.token.at < TOKEN_REFRESH_MS ? saved.token.value
      : await Promise.race([this.newToken(saved), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new RailError('timed-out')), deadline - this.clock()); })])
        .finally(() => clearTimeout(timer));
    const left = deadline - this.clock();
    if (left <= 0) throw new RailError('timed-out');
    try { return { bytes: (await railFetch(method, { token, ...fields }, this.fetchImpl, maxBytes, left, true)).bytes, token }; }
    catch (error) { await this.refused(error, token, saved); throw error; }
  }

  private async refused(error: unknown, token: string, saved: RailSaved) {
    // Only while it is still the stored token, so a newer one from another station is kept.
    if (error instanceof RailError && error.code === 'access-denied' && saved.token?.value === token) { saved.token = undefined; await this.storage.put(RAIL_KEY, saved); }
    // A rate limit pauses every station, and survives a restart. The token is kept: replacing it would spend the daily allowance.
    // Once only: a second refused call in the same pause writes nothing more (Neon, #303).
    if (error instanceof RailError && error.code === 'rate-limited' && (saved.pausedUntil ?? 0) <= this.clock()) { saved.pausedUntil = this.clock() + RAIL_PAUSE_MS; await this.storage.put(RAIL_KEY, saved); }
  }

  /** A new token; a rate limit on the mint itself pauses every station like one on a data call (CodeRabbit, #324). */
  private async newToken(saved: RailSaved): Promise<string> {
    try { return await this.token(); } catch (error) { await this.refused(error, '', saved); throw error; }
  }

  /** A new token, shared by concurrent callers. Never more than RAIL_MINTS_PER_DAY a day or one an hour. */
  private token(): Promise<string> {
    if (!this.minting) this.minting = this.mint().finally(() => { this.minting = undefined; });
    return this.minting;
  }

  private async mint(): Promise<string> {
    const saved = await this.state(), now = this.clock();
    if (saved.token && now - saved.token.at < TOKEN_REFRESH_MS) return saved.token.value;
    if (!this.env.NJT_API_USERNAME?.trim() || !this.env.NJT_API_PASSWORD?.trim()) throw new RailError('configuration-missing');
    saved.mints = saved.mints.filter((at) => now - at < DAY_MS);
    const last = Math.max(0, ...saved.mints);
    if (saved.mints.length >= RAIL_MINTS_PER_DAY || now - last < MINT_GAP_MS) throw new RailError('token-limit');
    saved.mints.push(now);
    await this.storage.put(RAIL_KEY, saved);
    const value = await railRequest('getToken', { username: this.env.NJT_API_USERNAME, password: this.env.NJT_API_PASSWORD }, this.fetchImpl);
    const flag = object(value) ? value.Authenticated : undefined;
    const ok = flag === true || (typeof flag === 'string' && flag.trim().toLowerCase() === 'true');
    if (!ok) throw new RailError(flag === false || (typeof flag === 'string' && flag.trim().toLowerCase() === 'false') ? 'access-denied' : 'unexpected-response');
    const token = object(value) && typeof value.UserToken === 'string' ? value.UserToken.trim() : '';
    if (!token) throw new RailError('unexpected-response');
    saved.token = { value: token, at: now };
    await this.storage.put(RAIL_KEY, saved);
    return token;
  }
}
