import { HISTORY_INTERVAL_MS, nextPollAt } from './history-journal';
import { reserveRequests, type RequestBudget } from './request-budget';
import { containsSecret } from './busdv-archive';
import { RAIL_STATIONS, RailError, railArchiveFailure, type RailArchiveMethod } from './rail';
import type { RawFeed, RawResponse } from './raw-archive';
import { ARCHIVE_CONNECTIONS, ARCHIVE_START_MS, ARCHIVE_TURN_MS, inPool } from './pool';
import { localYmd, serviceTimeToInstant } from '../src/domain/time';

/** D84 ("save all the data"): every RailData answer NJ Transit serves statewide, saved raw and private.
 *  Cadence follows the approved statewide plan: train positions every poll, every station's departure
 *  board every 15 minutes, station messages hourly, the station list and full station schedule daily. */
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR, BOARD_CYCLE_MS = 15 * MINUTE;
// The RailData guide allows five schedule calls a day and recommends starting after 1:30 AM Eastern.
const EASTERN = 'America/New_York', SCHEDULE_OPEN_MINUTE = 90, SCHEDULE_TRY_LIMIT = 4;
// Bound how long a reserved schedule call can wait for the rest of the poll.
const SCHEDULE_RESERVATION_MS = MINUTE;
/** Leaves a quarter of NJ Transit's 40,000 a day for the Train screen, which shares the same key. */
export const RAILDATA_REQUEST_LIMIT = 30_000;
const MAX_BOARDS_PER_POLL = 16, BOARD_MAX_BYTES = 2 * 1024 * 1024, POLL_MAX_BYTES = 8 * 1024 * 1024, DAILY_MAX_BYTES = 32 * 1024 * 1024;

export interface RailDataState {
  budget: RequestBudget; cursor: number;
  /** Station codes from the last good getStationList; until then, the Train screen's stations. */
  stations?: string[];
  tried: Partial<Record<Step, number>>; ok: Partial<Record<Step, number>>; reason?: string;
  scheduleAttempts?: { day: string; count: number; retryAt: number };
}
type Step = 'vehicles' | 'boards' | 'messages' | 'list' | 'schedule';
export const newRailDataState = (): RailDataState => ({ budget: { hours: {} }, cursor: 0, tried: {}, ok: {} });
export interface RailDataPlan { vehicles: boolean; boards: string[]; messages: boolean; list: boolean; schedule: boolean }
export interface RailDataFailure { feed: RawFeed; code: string; at: number; emptyBody?: true }
export interface RailDataSource {
  archiveRequest(method: RailArchiveMethod, fields: Record<string, string>, maxBytes: number, timeoutMs?: number): Promise<{ bytes: Uint8Array<ArrayBuffer>; token: string }>;
}
interface BundleEntry { method: RailArchiveMethod; station?: string; receivedAt: number; status: 'ok' | string; text?: string; base64?: string }

const count = (plan: RailDataPlan) => (plan.vehicles ? 1 : 0) + plan.boards.length + (plan.messages ? 1 : 0) + (plan.list ? 1 : 0) + (plan.schedule ? 1 : 0);
// Real time since Eastern midnight, so the window stays open when fall-back Sunday repeats 1:00 to 2:00 AM (Codex review #454).
const scheduleWindowOpen = (at: number) => at - serviceTimeToInstant(localYmd(at, EASTERN), 0, EASTERN, 'wall') >= SCHEDULE_OPEN_MINUTE * MINUTE;

function scheduleDue(s: RailDataState, day: string, now: number): boolean {
  if (!scheduleWindowOpen(now) || (s.ok.schedule !== undefined && localYmd(s.ok.schedule, EASTERN) === day)) return false;
  const attempts = s.scheduleAttempts;
  if (attempts) return now >= attempts.retryAt && (attempts.day !== day || attempts.count < SCHEDULE_TRY_LIMIT);
  // Older state only kept the last attempt. If it tried today, we cannot know how many calls it spent.
  return s.tried.schedule === undefined || localYmd(s.tried.schedule, EASTERN) !== day;
}

/** Station codes from getStationList's answer. Anything unexpected keeps the previous list. A reply
 *  with some rows lacking a valid STATION_2CHAR only adds its good codes to the previous list and
 *  never drops a station, so a partly broken reply cannot stop boards for the rest (CodeRabbit, #324).
 *  A fully valid reply replaces the list. Fewer than 10 good codes is never a list. */
export function stationCodes(bytes: Uint8Array, previous?: readonly string[]): string[] | undefined {
  let value: unknown;
  try { value = JSON.parse(new TextDecoder().decode(bytes)); } catch { return; }
  if (!Array.isArray(value)) return;
  const raw = value.map(row => row && typeof row === 'object' ? (row as Record<string, unknown>).STATION_2CHAR : undefined);
  const good = raw.filter((code): code is string => typeof code === 'string' && /^[A-Z0-9]{2}$/.test(code.trim())).map(code => code.trim());
  if (new Set(good).size < 10) return;
  const partial = good.length < raw.length && previous?.length;
  return [...new Set([...(partial ? previous : []), ...good])].sort();
}

/** Exact text when it is valid UTF-8 (the JSON NJ Transit sends), otherwise base64, so every byte can be rebuilt. */
function preserve(bytes: Uint8Array): Pick<BundleEntry, 'text' | 'base64'> {
  try { return { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) }; }
  catch {
    // In chunks: one string join per 32 KB instead of one per byte (Neon DEEP Nov 26).
    const parts: string[] = [];
    for (let i = 0; i < bytes.length; i += 0x8000) parts.push(String.fromCharCode(...bytes.subarray(i, i + 0x8000)));
    return { base64: btoa(parts.join('')) };
  }
}

export class RailDataArchive {
  constructor(private state: RailDataState, private source: RailDataSource, private clock = Date.now) {}

  /** Chooses and reserves this poll's requests. The caller persists the state before any I/O,
   *  so an eviction can never repeat a reservation's requests. */
  prepare(now: number): RailDataPlan | 'request-ceiling' | undefined {
    const s = this.state;
    const stations = s.stations?.length ? s.stations : Object.keys(RAIL_STATIONS);
    const sinceBoards = now - (s.tried.boards ?? now - HISTORY_INTERVAL_MS);
    const boardCount = Math.min(MAX_BOARDS_PER_POLL, stations.length, Math.max(1, Math.ceil(stations.length * Math.max(sinceBoards, HISTORY_INTERVAL_MS) / BOARD_CYCLE_MS)));
    const cursor = s.cursor % stations.length;
    const day = localYmd(now, EASTERN);
    const plan: RailDataPlan = {
      vehicles: s.tried.vehicles === undefined || now >= nextPollAt(s.tried.vehicles),
      boards: Array.from({ length: boardCount }, (_, n) => stations[(cursor + n) % stations.length]!),
      messages: now - (s.tried.messages ?? -Infinity) >= HOUR,
      list: now - (s.ok.list ?? -Infinity) >= DAY && now - (s.tried.list ?? -Infinity) >= HOUR,
      schedule: scheduleDue(s, day, now),
    };
    if (!plan.vehicles) plan.boards = [];
    if (!count(plan)) return;
    // Near the daily ceiling, boards give way first, so train positions and the daily files still fit
    // (Neon DEEP Nov 26: all or nothing refused the positions too).
    if (!reserveRequests(s.budget, count(plan), now, RAILDATA_REQUEST_LIMIT)) {
      if (!plan.boards.length) return s.reason = 'request-ceiling';
      plan.boards = [];
      if (!count(plan) || !reserveRequests(s.budget, count(plan), now, RAILDATA_REQUEST_LIMIT)) return s.reason = 'request-ceiling';
    }
    for (const step of ['vehicles', 'messages', 'list', 'schedule'] as const) if (plan[step]) s.tried[step] = now;
    if (plan.schedule) {
      const attempts = s.scheduleAttempts;
      // Keep one call spare below the daily API limit. Count the reservation even if the Worker restarts mid-poll.
      s.scheduleAttempts = { day, count: (attempts?.day === day ? attempts.count : 0) + 1, retryAt: now + SCHEDULE_RESERVATION_MS + HOUR };
    }
    if (plan.boards.length) { s.tried.boards = now; s.cursor = (cursor + plan.boards.length) % stations.length; }
    return plan;
  }

  async collect(plan: RailDataPlan): Promise<{ responses: RawResponse[]; failures: RailDataFailure[]; secrets: string[] }> {
    const responses: RawResponse[] = [], failures: RailDataFailure[] = [], secrets = new Set<string>(), entries: BundleEntry[] = [];
    const started = this.clock();
    const unstarted: string[] = [];
    const call = async (method: RailArchiveMethod, fields: Record<string, string>, max: number, station?: string) => {
      const schedule = method === 'getStationSchedule' ? this.state.scheduleAttempts : undefined;
      try {
        // The live bus poll waits for this turn, so a slow NJ Transit answer cannot hold it (Neon, #303):
        // nothing starts after ARCHIVE_START_MS, and nothing runs past ARCHIVE_TURN_MS.
        const at = this.clock(), elapsed = at - started;
        if (elapsed >= ARCHIVE_START_MS) { if (method === 'getTrainSchedule' && station) unstarted.push(station); throw new RailError('timed-out'); }
        let timeout = ARCHIVE_TURN_MS - elapsed;
        if (schedule) {
          const reservedAt = this.state.tried.schedule!;
          const reservationEnds = reservedAt + SCHEDULE_RESERVATION_MS;
          const midnight = serviceTimeToInstant(schedule.day, 86_400, EASTERN, 'wall');
          timeout = Math.min(timeout, reservationEnds - at, midnight - at);
          if (at < reservedAt || timeout <= 0 || !scheduleWindowOpen(at) || !scheduleWindowOpen(at + timeout - 1)) throw new RailError('timed-out');
        }
        const { bytes, token } = await this.source.archiveRequest(method, fields, max, timeout);
        secrets.add(token);
        // Checked on the exact answer, before preserve() may turn it into base64 the bundle's own scan
        // could not read (Neon, #303 and Nov26 g). An answer holding the token is never saved.
        if (containsSecret(bytes, [token])) throw new RailError('unexpected-response');
        return bytes;
      } catch (error) {
        const code = railArchiveFailure(error), at = this.clock();
        failures.push({ feed: `raildata-${method}`, code, at, ...(error instanceof RailError && error.emptyBody ? { emptyBody: true } : {}) });
        entries.push({ method, ...(station ? { station } : {}), receivedAt: at, status: code });
      } finally {
        if (schedule) schedule.retryAt = this.clock() + HOUR;
      }
    };
    const bundled = async (method: RailArchiveMethod, fields: Record<string, string>, step: Step, station?: string) => {
      const bytes = await call(method, fields, method === 'getTrainSchedule' ? BOARD_MAX_BYTES : POLL_MAX_BYTES, station);
      if (!bytes) return;
      entries.push({ method, ...(station ? { station } : {}), receivedAt: this.clock(), status: 'ok', ...preserve(bytes) });
      this.state.ok[step] = this.clock();
    };
    const whole = async (method: 'getStationList' | 'getStationSchedule', fields: Record<string, string>) => {
      const bytes = await call(method, fields, DAILY_MAX_BYTES);
      if (!bytes) return;
      const receivedAt = this.clock();
      if (method === 'getStationSchedule') {
        // Done only once the archive has it (Codex review #454): a full queue or spent write budget leaves
        // the day's later tries, and the try count above still keeps the day under NJ Transit's limit.
        const reservedAt = this.state.tried.schedule;
        responses.push({ feed: `raildata-${method}`, bytes, receivedAt, onAccepted: () => { this.state.ok.schedule = reservedAt; } });
        return;
      }
      // An empty or unreadable station list is still saved exactly, but is not the day's list: it is
      // asked again in an hour, and boards keep the last good list (CodeRabbit, #324).
      const codes = stationCodes(bytes, this.state.stations);
      if (!codes) failures.push({ feed: `raildata-${method}`, code: 'invalid-response', at: receivedAt });
      if (codes) this.state.stations = codes;
      // Done only once the archive has the answer (CodeRabbit, #324): see RawResponse.onAccepted.
      responses.push({ feed: `raildata-${method}`, bytes, receivedAt, ...(codes ? { onAccepted: () => { this.state.ok.list = receivedAt; } } : {}) });
    };
    // Two at a time, so queued calls never spend their timeout waiting for one of the Worker's 6 connections.
    const tasks: (undefined | (() => Promise<void>))[] = [
      plan.vehicles ? () => bundled('getVehicleData', {}, 'vehicles') : undefined,
      // Blank station and line ask for every station's messages (not checked against a live answer yet).
      plan.messages ? () => bundled('getStationMSG', { station: '', line: '' }, 'messages') : undefined,
      plan.list ? () => whole('getStationList', {}) : undefined,
      plan.schedule ? () => whole('getStationSchedule', { station: '', NJTOnly: 'false' }) : undefined,
      // Boards last: up to 16 catch-up boards must not push the hourly and daily calls past the start cutoff.
      ...plan.boards.map(station => () => bundled('getTrainSchedule', { station }, 'boards', station)),
    ];
    await inPool(tasks.filter(task => task !== undefined), ARCHIVE_CONNECTIONS, task => task());
    // Boards that never started go first next time, so a slow NJ Transit cannot skip the same stations
    // every cycle (CodeRabbit, #324). Their requests stay counted: they were reserved.
    const first = plan.boards.find(station => unstarted.includes(station));
    const list = this.state.stations?.length ? this.state.stations : Object.keys(RAIL_STATIONS);
    if (first !== undefined && list.includes(first)) this.state.cursor = list.indexOf(first);
    // One saved object per poll instead of one per answer keeps R2 operations near the bus feeds' rate.
    // Failed requests stay in the bundle as fixed codes, so a gap is visible inside the evidence too.
    if (entries.some(e => e.status === 'ok')) {
      const receivedAt = Math.max(...entries.map(e => e.receivedAt));
      entries.sort((a, b) => a.method.localeCompare(b.method) || (a.station ?? '').localeCompare(b.station ?? ''));
      responses.push({ feed: 'raildata-poll', receivedAt, bytes: new TextEncoder().encode(JSON.stringify({ v: 1, source: 'NJ Transit RailData TrainData', responses: entries })) as Uint8Array<ArrayBuffer> });
    }
    this.state.reason = failures[0]?.code ?? 'ready';
    return { responses, failures, secrets: [...secrets] };
  }
}
